# DES-003 — Resolver hardening

**Status:** draft

## Requirements

PRD-001 R1 (one resolver), R2 (root containment), R3 (file types), R4
(check at access time), R9 (fail closed), R10 (denied looks missing), R34
(create), R36 (replace with revision check), R38 (reversible), R58 (move),
R59 (delete to trash), R60 (every touched path covered), R63 (no write
sheds a restriction).
Governing: ADR-001 (descriptor-anchored resolver, `openat2` deferred),
ADR-002 (anchored writes, `mnt_id`, no-replace `mv`, residual risks),
ADR-003 (facts, unknown matches every limit (G2), git-crypt coverage,
configuration contract and `diff`), ADR-004 (native addon planned, its
step 7 Linux `openat2`; G5 same mount; W0 root allowlist under WSL only).
Proposed: ADR-007 (`docs/work/adr/ADR-007-resolver-hardening.md`), needed
because the design changes ADR-002's move, delete and update commit
protocol, adds `conflict` answers to `move` and `delete` and a recovery
path to `update`'s `conflict`, refuses writes on a root without native
no-replace, and adds the `mounts` configuration key with `cross-mount` and
`read-only-mount` answers (public contract).

Closes plan backlog "Resolver hardening": the `openat2`/`renameat2`
helper and directory anchors, W5, A1, A5, A8, and the `--prev-config`
decision. A5 follows the owner's W28 option C, "support mounted folders
properly" (item 5); it was given by voice and waits on his typed
confirmation (W48). Until then item 5's listed mounts are a proposal; the
rest of the design does not depend on it.

## Context and constraints

Threat model (ADR-004 Context): the MCP caller controls path strings and
bytes only; Obsidian Sync and other local writers change the vault
concurrently; a racing local process with the server's user is the
residual case. Writes run one at a time in-process
(`src/view/write-view.ts:518-520`), so every racer is outside the process.
Scales are ADR-004's (impact 1-5; P1-P5 = 0.5, 5, 20, 50, 85% per
deployment-year).

Runtime facts, checked 2026-12-18 (Node v26.15.0 sources; man-pages
master and Linux v6.18 sources fetched that day):

- N1 `node:fs` has no descriptor-relative call: `grep -n -i
  'openat\|renameat\|linkat\|dirfd\|O_PATH\|RESOLVE_'` over
  `doc/api/fs.md` prints nothing. `fs.Stats` has no mount id (`grep -n -i
  'mnt\|statx'` prints nothing); `fsPromises.statfs(path)` exists
  (`fs.md:2181`).
- N2 libuv 1.52.1 opens by path: `uv__fs_open` calls `open(req->path, …)`
  (`src/unix/fs.c:364`, `371`); its Linux `io_uring` path submits
  `OPENAT` and `RENAMEAT` with `AT_FDCWD` (`src/unix/linux.c:142`, `146`,
  `923`). `include/uv.h` declares no descriptor-relative call, so
  JavaScript gains no control from either path.
- N3 `node:ffi` exists since v26.1.0, "Stability: 1 - Experimental",
  "This API is unsafe" (`doc/api/ffi.md:3-18`); present only in builds
  with FFI support (`ffi.md:29-37`); restricted under the permission model
  unless `--allow-ffi` (`ffi.md:45-46`); the page never mentions errno
  (`grep -c -i errno` prints 0).
- N4 glibc 2.43 added an `openat2` wrapper (glibc `NEWS:54`); older glibc
  reaches it only through `syscall(2)`, as the man page still says
  (`openat2.2:24-27`). `renameat2` has a glibc 2.28 wrapper, Linux 3.15.
- N5 `openat2` `RESOLVE_BENEATH` refuses any component not beneath
  `dirfd` (`openat2.2:194-207`); `RESOLVE_NO_XDEV` refuses crossing any
  mount, bind mounts included (`:358-383`). With `RESOLVE_BENEATH` or
  `RESOLVE_IN_ROOT`, `EAGAIN` means only that a `..` component could not
  be proven not to escape; `RESOLVE_CACHED` also returns it when the
  lookup needs I/O (`:420-432`). It is not a rename notice. The kernel checks containment once at the end of the
  lookup and states that "userspace could move the path outside the root
  after this check" (`fs/namei.c:974-977`). So a native lookup refuses a
  mount or symlink before the leaf is opened, but binds nothing after.
- N6 GNU coreutils 9.5 added `mv --exchange`, atomic "if source and
  destination are on a single file system that supports atomic exchange"
  (coreutils `NEWS:1626-1631`); it calls `renameat2(…, RENAME_EXCHANGE)`
  and, on any error, fails without a copy fallback (9.5 `src/copy.c:2722`,
  `2798-2812`). ADR-002 already requires 9.5.
- N7 `fsync` of a file does not persist its directory entry; the
  directory needs its own `fsync` (`fsync.2:55-63`).
- N8 No mature package: `npm search openat2` and `renameat2` list
  `@cocalc/openat2` 0.2.0, `@openclaw/fs-safe` 0.29.0 (ADR-004: fails
  maturity), `mv-exchange` 0.1.1 (2018); all below 1.0.

Mount facts:

- N9 `/proc/self/fdinfo/<fd>` `mnt_id` is the mount holding the file
  (`proc_pid_fdinfo.5:52-57`), the ID of `/proc/self/mountinfo` field 1,
  which "may be reused after umount" (`proc_pid_mountinfo.5:36-37`): the
  kernel hands out the lowest free ID (`fs/namespace.c:219-229`). A line
  has optional fields ending at a lone `-`, so fields 9-11 are found after
  that separator (`:28-29`, `88-102`). Field 2 is the parent mount; a
  mount stacked at one path has the hidden mount as parent (`:40-51`).
  Field 3 is `st_dev`, field 4 the folder of the file system the mount
  shows, field 5 the mount point, field 9 the type, field 10 the source
  (`:70-98`). Paths in fields 4 and 5 escape space, tab, newline and
  backslash as octal (inferred from `fs/proc_namespace.c`).
- N10 `statx` `STATX_MNT_ID_UNIQUE` (Linux 6.8) gives a mount ID "not
  reused while the system is running" (`statx.2:271`, `446-452`); the
  kernel draws it from a 64-bit counter (`namespace.c:84`, `226`). Node
  has no `statx` (N1); the unique ID needs the addon.
- N11 `rename` and `link` fail `EXDEV` across mounts, even two mounts of
  the same file system (`rename.2:405-411`); `rename` can fail `EBUSY` on
  a mount point. Btrfs also fails a rename between two subvolumes of one
  mount with `EXDEV` (`fs/btrfs/inode.c:8396-8397`); each subvolume has
  its own `st_dev` (inferred).
- N12 `RENAME_NOREPLACE` needs file system support: ext4 since Linux 3.15,
  btrfs, tmpfs and cifs since 3.17, xfs since 4.0, others in 4.9
  (`rename.2:182-200`); an unsupported flag fails `EINVAL`. `RENAME_EXCHANGE`
  is accepted by ext4, btrfs, xfs and tmpfs (`fs/ext4/namei.c:4195-4203`,
  `fs/btrfs/inode.c:8654-8657`, `fs/xfs/xfs_iops.c:483-487`,
  `mm/shmem.c:4044-4047`); it swaps entries of any type
  (`rename.2:161-167`). On `EINVAL`, `ENOSYS` or `ENOTSUP`, gnulib's
  `renameatu`, which `mv` uses, emulates `RENAME_NOREPLACE` with
  `fstatat` then `renameat` ("has a race") and fails `RENAME_EXCHANGE`
  with `ENOTSUP` (`lib/renameatu.c:100-170`). `--no-copy` stops only the
  copy fallback; no `mv` flag stops this emulation.
- N13 `statfs` magic: ext2/3/4 0xef53, btrfs 0x9123683e, xfs 0x58465342,
  tmpfs 0x01021994, FUSE 0x65735546 (`statfs.2:75-147`).
- N14 Mount namespaces copy the mount list at creation; later mounts
  propagate only through shared or slave mounts
  (`mount_namespaces.7:39-58`, `84-127`). The server sees its own
  namespace, so checks run on its own descriptors and `mountinfo`.
- N15 Anonymous devices, which FUSE and tmpfs use, are also allocated
  lowest-free (`fs/super.c:1261`), and a FUSE root folder always has the
  fixed node ID `FUSE_ROOT_ID` 1 (`include/uapi/linux/fuse.h:281`). So an
  `sshfs` to another host mounted after the first is gone can show the
  same mount ID, `st_dev`, inode, root and type; only field 10 differs.
- N16 `sshfs -o reconnect` reconnects inside the same mount; files opened
  before fail and must be reopened (`sshfs.rst:86-89`). Nothing in the
  mount table changes. A FUSE request has no timeout by default
  (`fs/fuse/inode.c:42-44`); the sysctl `fs.fuse.default_request_timeout`
  sets one (`fs/fuse/sysctl.c:33`, v6.18). Node runs file calls on libuv's
  pool of 4 threads by default (`deps/uv/src/threadpool.c:39`, `204`), so
  four calls blocked on a dead share stall every file call of the process.
- N17 Git reads `.gitattributes` from the work tree by path; when that
  file is missing from the work tree, the index copy is used instead
  (`Documentation/gitattributes.adoc:79-80`). `git check-attr` takes any
  path, existing or not.

Consequence: Linux `openat2` and `renameat2` need native code, an N-API
addon (ADR-004 M2) or the experimental `node:ffi`. Neither binds a commit
to a path (N5), so A1, W5, A8 and a held folder moved after its check
need the same protocol in every option. Native calls add three things C
lacks: a refusal before a leaf on another mount is opened, a no-replace
that fails instead of emulating, and the unique mount ID.

## Guarantees and limits

The design claims, on Linux with writes on ext4, btrfs, xfs or tmpfs:

- G-a A move or delete publishes only what was approved, against writers
  that act by path (Sync, editors), and only if every policy input the
  approval used is unchanged at the sweep. A writer holding a descriptor
  inside the source narrows it to the span from the sweep's first entry
  to the publish. The stage can move an entry written after approval
  into the call's hidden trash, never to a served path (R60 change, W75;
  item 1).
- G-b A commit whose held folder, listed mount or root is no longer in
  place is detected after the commit and undone when the server can
  prove what it is undoing; otherwise the content is kept and named. A
  folder moved out and back before the check is not detected (item 2).
- G-c An update never silently replaces another writer's version. A
  change before the exchange answers `conflict` and leaves the newest
  version at the target; a change after it is later than the update and
  stays at the target. Every displaced version stays in the vault or its
  trash, named. The target is not unchanged during the exchange window
  (item 3; R36 narrowed, W50).
- G-d A folder a call made survives a power cut once the call answers
  without `cleanupFailed`, on a persistent file system (item 4).
- G-e Reads and writes reach only the root's mount and ready listed
  mounts, each the mount object recorded at start (item 5).
- G-f After the root path is replaced or a mount is placed over it, reads,
  writes and every coverage answer, cached or fresh, refuse; nothing
  follows the pinned tree to its new path (item 7).
- G-g A write runs only on a mount where, at start, the server's own `mv`
  exchanged two files natively, and whose type has native no-replace
  (item 5).

Residual risks, each with its owner decision: "Residual risks" below.

## Proposed design

Per item: today, failure sequence, fix, native versus Node.

### 1. Folder move or delete racing a sync (A1)

Today: `#inspect` walks the source and judges each entry
(`src/write/writer.ts:515-567`); `approve` runs once; `#rename`
re-checks only the source's inode and kind, then runs `mv`
(`writer.ts:582-608`). ADR-002 lists the gap.

Sequence: rule `deny path: inbox/hr/**` for the caller; the caller holds
`move` on `inbox/**` and `archive/**`.

1. Caller: `move inbox archive/inbox`. The walk finds no `inbox/hr`;
   `approve` allows.
2. During the walk or before `mv`, Sync writes `inbox/hr/salary.md`.
3. `mv` publishes `archive/inbox/hr/salary.md`; the deny no longer
   matches and the caller reads it. R63 broken. The window is the whole
   walk, seconds on a large folder with `hold` or `judge` (inferred).

For `delete` the late file lands in `.trash`: hidden and restorable, but
moved without a decision (R60). A file source has the same gap in its
content: Obsidian rewrites a file in place (inferred), so the inode the
check compares stays while its tags change.

Fix. The first pass records, per entry, its kind and inode; for a file
its stat key (dev, ino, size, mtime, ctime) and, when content was read,
its revision; for a folder its sorted entry names. `approve` runs once,
on that pass, while every name and every `.gitattributes` is in place, so
coverage comes from the live tree. The pass also records the stat key of
every policy input the approval used outside the source: the set
`#revalidate` already keys for the approved paths (repository
`info/attributes`, git config, index, `core.attributesFile`, and the
`.gitattributes` of every folder above the root and above each path;
`src/policy/facts.ts:582-583`, `637-641`), a missing one recorded as
missing. The fact store exposes that set and its keys; it already reads
them by path.

Folder source:

1. Stage: `mv` the source into this call's private folder
   `.trash/<UTC time>-<random>/<rel>` of the trash on the source's own
   mount (item 5). Writers by path lose the path from here on.
2. Verify: walk the staged folder through its held descriptor and compare
   with the first pass. Physical paths (under the stamp) are what
   `readChecked` checks the kernel path against; the record is keyed by
   the logical path (the source's). Any entry added, removed, of another
   kind or inode, or a file with another stat key, is a change. A file
   whose key is unchanged but was racy at the first pass (ADR-003's 2 s
   rule) and whose content the policy used is read again and its revision
   compared. No second `approve` and no git call run on staged names, so
   N17's index fallback never applies.
3. Sweep, immediately before publishing: every staged folder, deepest
   first, is listed again through its held descriptor and its names
   compared with the first pass (a name added by a descriptor holder is a
   change); every entry is `lstat`ed by held parent and its key compared;
   then every recorded policy input is stat'ed by path and compared. A
   racy input (changed within 2 s of the first pass) counts as changed.
4. No change: `delete` is done; `move` publishes the staged folder to the
   target with the no-replace `mv`, then removes the empty stamp folders.
5. A change, a bound or a deadline: undo with a no-replace `mv` back to the
   source and answer `conflict`; the caller retries, and the retry's first
   pass sees the late file. If the source name was taken meanwhile (Sync
   recreating `inbox/hr/` by path), the folder stays in `.trash` and the
   answer is `conflict` with its trash path. Nothing is removed (R38).

What stays open. A writer holding a descriptor inside the staged folder
can change an entry after the sweep has checked it, so the gap runs from
the sweep's first entry, not its last, to the publish: one `readdir` per
folder and one `lstat` per entry, then one `mv` start-up. A policy input
outside the source stays writable by path; its gap runs from its re-stat
to the publish (one `mv` start-up). Both are residuals.

The stage moves whatever is in the folder at that instant, a file written
after the first pass included. That entry is touched without its own
approval, which R60 ("allow it only if the grant's path patterns cover
every one") does not permit; it moves only into the hidden per-call trash,
never to a served path, and step 5 moves it back. If the restore fails,
the late entry stays in the trash with the folder, named in the answer.
CHG to R60 needed (W75); without it, the stage goes and a path writer
regains the gap between the sweep and the publish.

A file source is not staged: right before its `mv`, its stat key is
compared with the first pass's (and, if racy and content was used, its
revision), and the policy inputs are re-stat'ed; a change answers
`conflict`.

Native versus Node: identical protocol either way; `renameat2` only saves
the `mv` processes. Node now.

### 2. A held folder moved after its re-check (ADR-002 residual)

Today: `#stillHeld` reads the folder's kernel path and mount before the
commit (`writer.ts:416-422`); `link`, `rename` and `mv` then act on the
held descriptor (`writer.ts:217`, `276`, `590`).

Sequence: a local process moves `vault/notes` to `/tmp/notes` between
`#stillHeld` and `link`; the create lands in `/tmp/notes/new.md`, outside
the root, and answers ok.

Fix: after every commit, re-run `#stillHeld` on every held folder, check
`root in place` (item 7), and, for a commit at or below a ready listed
mount, open the listed path from the pinned root and compare its mount
ID with the recorded one (item 5). The server cannot tell whether a
failed check means the folder moved before the commit (the write landed
outside) or after it (the write landed inside and was then moved with
the folder); both answer `conflict`. A folder moved out and back between
the commit and the check passes it: the write was outside the root for
that span (residual).

Undo never unlinks a public name: it first renames the entry to a private
name (`.gvm-undo-<random>`, no-replace) in the same held folder, then
checks that entry, so the check and the removal act on a name no path
writer uses. Claiming fixes the name, not the bytes: a writer that opened
the public name before the claim can still write into the inode. So undo
removes an entry only when it is the server's inode and its content,
read through a descriptor opened on the private name, has the caller's
revision; another writer's bytes in the server's inode make it unproven.

| Commit | Undo when the check fails | Ownership unproven |
| --- | --- | --- |
| create (`link`) | before the temporary name is removed: claim the new name; same inode as the still-linked temporary file and the caller's revision → unlink both | keep the claimed entry at its private name, remove only the temporary name; answer `conflict` naming it |
| move publish (folder) | `mv` the published folder back into its stamp folder | stays where it is; answer `conflict` naming it |
| move (file) | `mv` the file back to its source name, no-replace | stays; `conflict` naming it |
| stage (item 1) | as item 1 step 5 | stays in `.trash`; `conflict` with its trash path |
| delete (trash) | none: the content is in the trash already | — |
| update (exchange) | item 3, step 3 | item 3, steps 4 and 5 |

`mkdir` and temporary files act only inside a held folder: a folder moved
before the commit takes them with it, and the failed pre-commit check
removes them as today (`unmake`: same inode and empty, `writer.ts:638`;
the temporary file by its private random name). A crash between a commit
and its undo leaves the write wherever its folder went, a residual.

New hook: `afterCheck`, after the last pre-commit check and before the
system call, so a test moves the folder inside the gap; `beforeCommit`
runs before `#stillHeld` (`writer.ts:215-216`) and cannot.

Native versus Node: no call binds a commit to a path (N5). Node now.

### 3. Update overwrites a change after its re-check (ADR-002 residual)

Today: `update` re-reads the revision, then `rename`s the temporary file
over the target (`writer.ts:271-276`). A Sync write between the two is
lost from the vault (kept only in Sync's history).

Fix, with T the target name, X the temporary file's private name, A the
re-checked inode with revision r, and B the caller's new inode:

1. `mv --exchange --no-copy -T -- X T` (N6), from held folder
   descriptors. Exit 0 is confirmed by `lstat`: X must no longer be B.
   The update takes effect here; a version written to T after this
   instant is later than the update.
2. X now holds what was at T at step 1. If it is a regular file, inode A,
   with revision r (read through a descriptor opened on X): unlink X;
   answer ok. Whatever T holds now (B, or a later version) stays.
3. Otherwise a change reached T before step 1; the answer is `conflict`,
   and the version found at step 1 (in X) must end at T unless a later
   one is there. `lstat` T:
   - T is still B: exchange X and T again. If X then holds B with the
     caller's revision, unlink X: the target holds the version found at
     step 1, nothing displaced.
   - T is not B (a version written after step 1), or T is missing: no
     swap-back; that later version (or the deletion) stands, and X moves
     to `.trash/<stamp>/<rel>` of the target's mount, named in the answer.
4. After a swap-back, X holds neither B with the caller's revision: a
   version was written to T between the `lstat` and the swap-back, and it
   is now in X. It moves to the trash, named; the target holds the
   version found at step 1. The newest version is then in the trash, not
   at the target (residual; a second swap would race again).
5. A swap-back, exchange confirmation or trash move that fails: nothing is
   unlinked, the answer is `conflict` with `cleanupFailed`, naming the
   hidden `.gvm-` path, which version it holds (the caller's, or the one
   found at step 1) and that T holds the other.

Nothing is unlinked unless it is proven A with revision r, or B with the
caller's revision; every other version stays at T, in the trash or at a
named `.gvm-` path. Between steps 1 and 3 the caller's bytes are visible
at T (Sync can copy them), and a crash there leaves them at T with the
other version at the hidden X; README names `.gvm-` files as recoverable.
So R36's "leave the file unchanged" holds against every change seen
before step 1, and against a later one only at the end of the call (W50).

The temporary file is written in the target's own folder
(`writeTemp(parent, …)`, `writer.ts:702-722`), so the exchange never
crosses a mount (N11). On a file system without exchange `mv` fails (N6,
N12) and the update answers an error with nothing changed. Startup probes
`--exchange` with `--version` as `findMv` probes the other flags.

Residual: a writer holding the target open and writing after step 2's
or step 3's read loses that write, as with `rename` today.

Native versus Node: `renameat2(RENAME_EXCHANGE)` in an addon saves the
process; the protocol is the same. Node now.

### 4. New folders' ancestors not synced (TASK-002 W5)

Today: `#mkdir` makes each missing folder (`writer.ts:484-488`); `create`
syncs only the file's folder (`writer.ts:229`), `move` and `trash` the
two end folders (`writer.ts:316-319`, `360-365`).

Sequence: `create a/b/c.md` with `a` and `b` new; power fails within the
file system's commit interval; after reboot `b`'s entry in `a`, or `a`'s
in the root, is gone, and so is `c.md`, which was reported committed (N7).

Fix: `#openFolders` keeps each made folder's parent open. After a commit,
each folder whose entries changed is synced, deepest first:

| Step | Folders synced |
| --- | --- |
| create | the file's folder; each made folder, then its parent |
| update | the target's folder (X and T share it) |
| move publish, file move | both parents of the rename; each made folder, then its parent |
| stage, delete | the source's parent; the stamp chain under `.trash` (each made folder, then its parent) |
| undo (item 1 step 5, item 2) | both parents of each undo rename |
| stamp cleanup after publish | none: a leftover empty stamp folder after a crash is harmless |

A failed sync sets `cleanupFailed`: committed, durability unconfirmed
(README). Each `fsync` acts on its folder's own file system; a made
folder's parent is on the same mount, because a listed mount's folder is
never made (item 5). On tmpfs nothing survives a reboot; G-d claims
persistent file systems only.

Native versus Node: `FileHandle.sync()` on a folder suffices. Node now.

### 5. Mounted folders inside the vault (A5, W28 option C)

Today: the writer checks `mnt_id` on every folder and file it opens
against the root's (`writer.ts:411-413`, `458`, `473`, `499`), so writes
refuse every mount; the resolver checks none
(`src/resolver/resolver.ts:88-112`, `src/resolver/fd.ts:147-187`), so
reads enter any mount. `fs.Stats.dev` cannot replace `mnt_id`: two mounts
of one file system share the device (N9 field 3, N11).

Sequences, today and under a naive allowlist:

1. The owner's user mounts an `sshfs` share on `vault/shared`; a caller
   with `read` on `shared/**` reads the remote tree, and the kernel path
   read-back passes because the path is under the root.
2. An allowlist that checks only the name: `vault/shared` drops off the
   network and unmounts; a create of `shared/new.md` lands in the empty
   mount-point folder on the root's file system, hidden once the share
   remounts.
3. An allowlist that records the mount's identity without holding it: the
   share is unmounted and an `sshfs` to another host is mounted there; N15
   lets it show the same ID, device, inode, root and type.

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
invalid list refuses): each entry a string `segmentsOf` accepts; no dot
segment (never served, R55); not the root; unique after NFC and case
folding; at most 32 entries. Strings only; an object form can later sit
beside them without breaking a file.

Protected locations: the configuration file, the audit log's and key's
folders, `stateDir`, and the `--prev-config` file when given.

Extent: what a tree serves, as `(device, path in its file system)` from
`mountinfo`. For the root: its mount's field 3, and field 4 joined with
the root's path below field 5. For a listed mount: its fields 3 and 4.
For a protected location, the same computation on the mount of the
descriptor the server reads it through: for an existing file (the
configuration, the audit log, the audit key, `accepted-rules.json`, the
`--prev-config` file) the descriptor it opens the file with, so a bind
mount on the file itself is seen (its own line, field 5 the file, field 4
its source path); for a folder, or a file not yet made, an
`O_RDONLY|O_DIRECTORY` descriptor on the folder. A file made at start
(the audit log or key) is checked through its new descriptor once made.
Two extents overlap when their devices are equal and one path is a
segment prefix of the other. Lines are parsed after the lone `-`
separator and octal escapes decoded (N9). A hard link of a protected file
inside the vault is no alias: the resolver and the writer refuse a file
with more than one link (`src/contracts.ts:43`, `writer.ts:573`), and the
audit files require one link (`src/audit/file-audit.ts:165`).

State, checked by start, `explain` and `dry-run` on the held root, never
by `diff` (it reads files without the vault, `config.ts:422-426`). Outer
entries first, the anchor opens each listed folder from the held root,
one `O_NOFOLLOW` segment at a time. It is ready when all hold, else
closed with the state in brackets:

1. it exists (`absent`) and is a folder (`not-a-folder`);
2. its descriptor's `mnt_id` differs from its parent folder's, and that
   mount's field 5, decoded, is `<root>/<entry>` (`not-a-mount`); no other
   line has that mount point (`stacked`);
3. every folder above it is on its expected mount (below), so a listed
   path is never reached through an unlisted mount (`under-unlisted`);
4. its extent overlaps neither the root's nor another listed mount's
   (`aliases`): a bind of `vault/notes` at `vault/alias` would serve each
   note under two paths, and a path limit on one would miss the other;
5. its extent holds no protected location (`exposes-protected`): a bind of
   the configuration folder would let a caller change its own access;
6. its `statfs` type passes the root's allowlist under WSL
   (`src/fs/root-type.ts`, ADR-004 F14) (`type-refused`).

For a ready mount the anchor keeps an open descriptor on the listed
folder for the server's life (W71). The mount cannot be freed while it is
held, so its ID is never reused (N9, N15): any mount later found at that
path has another ID. An ordinary `umount` then fails `EBUSY`; `umount -l`
detaches it and closes the entry. The anchor also records the ID, the
folder's `(dev, ino)`, fields 3, 4, 9 and 10, and whether the type takes
writes. A closed entry never stops the start: the server prints one
warning naming the entry and its state, writes an audit line, and serves
nothing at or below it (W52).

Trust at start: a listed path trusts whatever the operator has mounted
there when the server starts; the `start` audit line and the warning
print type, source and root, so a changed source is visible (W72).

Reads: each path's expected mount is the recorded mount of the deepest
ready listed path at or above it, else the root's. Each request opens
from the pinned root; every opened folder and leaf must be on its
expected mount, and a listed folder must also keep its recorded
`(dev, ino)`. Otherwise the open reads as `special` (missing to a caller,
R10) and the walk does not enter it:

- a mount at an unlisted path (nested in a listed one, a bind-mounted
  file): `unlisted-mount`;
- a listed path unmounted, replaced or stacked over since start, which
  shows another mount ID at the path: `mount-changed`;
- anything at or below a closed listed path: `mount-closed`.

Before opening, each request reads `mountinfo` once (served by the
kernel from its mount table; inferred, `show_mountinfo` in
`fs/proc_namespace.c` asks no file system) and refuses, without opening
it, any path that is a mount point not listed and ready. The check after
the open stays the authority; the snapshot only keeps a known unlisted
mount's file system from seeing, or stalling on, the open.

A changed mount stays closed until the next start: a mount that comes
back cannot be told from another with the same values (N15). Not covered: a
remount that changes options of the same mount object, a FUSE reconnect
inside it (N16), and, within one request, descriptors opened before a
stack or lazy detach, which keep reading the approved mount until the
request ends; the next request opens from the root and refuses.

Errors and stalls: under a listed mount an I/O error (`EIO`, `ENOTCONN`)
answers that read as unavailable and marks that folder `special` in a
walk, which goes on. A dead FUSE or network share may never answer (N16:
no FUSE request timeout by default), and each blocked call holds one of
libuv's four threads, so four blocked calls stall every file call of the
server. Bound (W77): every file call the server makes on a listed mount
whose type is not ext4, btrfs, xfs or tmpfs, the fact store's
`.gitattributes` stats included, takes one of two shared slots; a call
waiting more than 10 s for a slot answers unavailable (a walk marks that
folder `special` and goes on), so the root and native mounts always keep
two threads. Git runs are child processes, ended by their timeout
(`facts.ts:697`). A slot held by a call that never returns stays held
until the share answers; README recommends
`fs.fuse.default_request_timeout` (N16) on hosts with FUSE mounts. The
entry stays ready; a reconnect serves it again.

Writes, each on one mount:

- Create and update write the temporary file in the target's own folder
  (`writer.ts:702-722`), so `link`, `rename` and the exchange never cross
  a mount (N11).
- The root and each listed mount take writes only when their `statfs`
  type is ext4, btrfs, xfs or tmpfs, where `RENAME_NOREPLACE` and
  `RENAME_EXCHANGE` are native (N12, N13), and when the start probe
  passes. With `writes: true`, a root of any other type refuses the
  start, naming the type (W70); a listed mount of another type (FUSE,
  NFS, cifs, vfat) is read-only to the server, and a write there answers
  `invalid`, reason `read-only-mount` (W56).
- Start probe, per writable mount: in a fresh private folder
  `.trash/.gvm-probe-<random>` on that mount, the server writes two files
  and runs its own `mv --exchange --no-copy -T` on them, then checks by
  inode that they swapped, and removes the folder. gnulib has no fallback
  for exchange: when `renameat2` is missing, filtered (`ENOSYS`) or
  refused by the file system (`EINVAL`, `ENOTSUP`), exchange fails
  (`lib/renameatu.c:100-170`). The four allowed types accept
  `RENAME_NOREPLACE` wherever they accept `RENAME_EXCHANGE` (their flag
  masks, N12), so a passing probe on one of them means `mv`'s no-replace
  is native in this process's environment. A failed probe refuses the
  start for the root and makes a listed mount read-only, naming the
  mount. Not covered: a system call filter that passes exchange but
  rejects no-replace (residual). TASK-011 AC-15 runs each type for real;
  a type without a passing run leaves the write allowlist (W76).
- Delete moves into the trash on the source's own mount:
  `<mount>/.trash/<UTC time>-<random>/<path below the mount>`; the answer
  and the audit name it from the root (`shared/.trash/…`). `.trash` is a
  dot segment, never served (R55). R59 says "the vault's `.trash/`
  folder": CHG needed (W55).
- Before any change, a `move` whose two parents have different expected
  mounts or different `st_dev` (a btrfs subvolume boundary, N11), or a
  `move` or `delete` whose source is or holds a listed folder, or whose
  source and trash differ in `st_dev`, answers `invalid`, reason
  `cross-mount`. The message says moves across a mount or subvolume
  boundary are not supported (W54). An `EXDEV` from `mv` that slips past
  the check (a mount placed after it) also answers `cross-mount`: before
  any rename, nothing changed; at a folder publish, after the stage, the
  stage is undone as item 1 step 5, and if the restore fails the folder
  stays in `.trash`, named, as there.
- A commit at or below a listed mount that a stack or lazy detach hid
  after the request opened its folders lands on the recorded mount
  through the held descriptors, invisible at its path. The post-commit
  check (item 2) finds the listed path on another mount ID, closes the
  entry (`mount-changed`), undoes the commit through the same held
  descriptors per item 2's table, and answers `conflict`, reason
  `mount-changed`; content it cannot prove stays on the hidden mount and
  the answer names its path below the entry.
- No write makes a listed folder or anything below a closed one.

Audit (`AuditRecord`, `src/contracts.ts:110-131`):

- At start, one `start` line per entry: `path` the listed path
  (configuration, not caller data); `outcome` `ok` with reason
  `mount-ready` or `mount-read-only`, or `unavailable` with `mount-absent`,
  `mount-not-a-folder`, `mount-not-a-mount`, `mount-stacked`,
  `mount-under-unlisted`, `mount-aliases`, `mount-exposes-protected` or
  `mount-type-refused`; for a ready entry, the type, source and root.
- A refused read or write: rule `special`, reason `unlisted-mount`,
  `mount-changed` or `mount-closed`, the path hashed as for every denial.
- A refused write: reason `cross-mount` or `read-only-mount`.
- The first `mount-changed` per listed path while serving also goes to
  stderr, once.

`diff` and the accepted state: `AcceptedConfig` gains `mounts`, sorted; a
state recorded before it reads as `[]`. An added entry is a widening
(`mount-added`, needs `ack`, ADR-003 change safety); a removed one
narrows. `explain` prints the state of the path's listed mount, if any;
`dry-run` prints every entry's state.

Native versus Node: Node reads `fdinfo` per opened entry, after the open,
and `mountinfo` once per request (S1 measures both against
`docs/records/verification/TASK-003-bench.md`), and `statfs` once per
entry at start. The addon would
refuse before the open (N5) and give the unique ID (N10); the rules stay.

### 6. The `.gitattributes` walk follows a swapped folder (A8)

Today: with no repository, `gitCryptMention` lists folders by absolute
path (`src/policy/facts.ts:335`) and opens each `.gitattributes` by
absolute path (`facts.ts:347`, `371`); `O_NOFOLLOW` covers only the last
component. It bypasses the resolver (R1).

Sequence: discovery lists `vault/sub` as a folder; a local process
replaces `sub` with a symlink to `/`; the walk lists and descends `/`,
opening every `.gitattributes` on the host.

Fix: the walk runs on `resolver.entries`, admitting only dot entries
named `.gitattributes`, and reads each through `resolver.openStatus` with
the 1 MiB bound. A `.gitattributes` that is not a regular single-link
file, too large, unreadable or changed while read counts as a mention
(coverage unknown, which matches every limit, ADR-003 G2); one gone by
the time it is opened marks the result racy, so the next probe
rediscovers.

Not changed: change detection stats `.gitattributes` and `.git` by
absolute path (`facts.ts:303-313`, `608-625`), which follows a swapped
intermediate folder; it records only a stat key, and a different key
triggers rediscovery through the resolver. Git itself reads by path
(item 7).

Native versus Node: nothing native needed. Node now.

### 7. Directory anchors and root replacement

Today: the resolver and the writer each pin the root with their own
`openRoot` (`src/wiring.ts:49`, `59`); the fact store and git use the
root path (`wiring.ts:34`, `facts.ts:688`). A root swapped between the
two `openRoot` calls at start leaves reads and writes on different
trees. After start, a swapped root already makes reads refuse
(`outside-root`, `resolver.ts:105`) and writes refuse (`missing`,
`writer.ts:419-420`), but git runs with `cwd` set to the root path and
reads the replacement tree's attributes.

Fix: `src/resolver/anchor.ts`, one job: hold folder descriptors under the
pinned root and prove them still there. It owns the pinned root, the
recorded mounts (item 5), `open folder under anchor`, `still at its
path`, `expected mount of a path`, `on its expected mount` and `root in
place`. `root in place` holds when the pinned descriptor's kernel path is
the configured root, and a descriptor opened on that path
(`O_RDONLY|O_DIRECTORY|O_NOFOLLOW`) has the pinned `(dev, ino)` and the
pinned mount ID. The mount ID catches a bind mount of the same folder
over the root path: same inode, but a new mount without the listed
mounts below it, which git, reading by path, would then see. Wiring pins
the root and probes the listed mounts once and passes the anchor to the
resolver, the writer and the fact store.

Root replaced after start: uniform refusal. Reads and writes refuse as
today, and the writer's post-commit check includes `root in place`
(item 2). `coverage()` (`src/policy/facts.ts:483`) checks `root in place`
on entry and before it returns, on every call, whether it runs git, walks
or answers from its cache; a failure makes every answer of that call
unknown and drops the cache. Nothing follows the pinned tree to its new
path.

Residual: git reads attributes by path (ADR-004 Breaks 7), so a root
swapped out and back within one git run, or a folder swapped for a
symlink during it, can feed git another tree's `.gitattributes`. Running
git with `cwd` `/proc/self/fd/<root>` is an open question for ADR-004's
revision.

### 8. `--prev-config` placement race

Today: the file is opened and read (`src/config/config.ts:393-410`); then
`placementProblem` realpaths and stats the path and compares dev and
inode (`config.ts:480-506`). A path component swapped between them can
pass.

Risk: impact 4 (a baseline inside the root lets a caller defeat the
widening check), P1 (a local writer outside the vault racing the
operator's start): score 4, inherent and residual. Fix cost: a held-parent
placement walk, which duplicates TASK-005 AC-5's identity checks unless
it replaces them. Recommendation: stays accepted; it moves with the
configuration placement work in plan backlog item 1. Item 5's extent
check covers the baseline file against listed mounts.

Root-side gap found with item 5: `insideRoot` compares ancestors with the
root's `(dev, ino)` (`config.ts:559-571`), so a protected file under a
bind mount of a vault folder elsewhere (`/srv/cfg` bound from
`vault/sub`) passes, and a caller can rewrite it through `vault/sub`.
The same holds for a bind mount on a protected file itself (the audit key
path bound from `vault/notes/k.md`): its parent folder passes, and the
caller reads the key through the vault. Item 5's extent check, run for
the root too and on each existing protected file's own descriptor,
catches both at start (W73). A bind placed after start is not seen
(residual).

## Residual risks

Impact and probability per ADR-004's scales; residual after this design.

| Risk | I | P | Score | Decision |
| --- | --- | --- | --- | --- |
| A writer holding a descriptor inside a staged folder or a judged file changes an entry after the sweep checked it, before the publish (G-a) | 4 | 1 | 4 | W78 |
| A policy input outside the source (a `.gitattributes` above it or the target, git config, index) changes between its re-stat and the publish | 4 | 1 | 4 | W78 |
| The stage moves an entry written after approval into the call's hidden trash and back, without its own approval (R60) | 1 | 3 | 3 | W75 |
| The restore after a stage fails (source name retaken by a path writer): the folder and any late entry stay in `.trash`, named in the answer | 3 | 2 | 6 | W75 |
| Crash or namespace change between an out-of-place commit and its undo (G-b) | 4 | 1 | 4 | W78; README |
| Commit while a held folder is out, folder back before the post-check: the write was outside the root for that span | 4 | 1 | 4 | W78 |
| Update: caller's bytes visible at the target during the exchange window; crash there leaves them, the other version at a hidden `.gvm-` name (G-c) | 3 | 1 | 3 | W50 |
| Update: a version written between the target check and the swap-back ends in the trash, named, not at the target | 2 | 1 | 2 | W50 |
| A writer holding a file open writes after the server's ownership read (update's displaced check, undo's claim) | 3 | 1 | 3 | accepted (as today) |
| Git reads attributes by path: root or folder swapped during one git run (G-f) | 4 | 1 | 4 | ADR-004 revision |
| ADR-001's out-and-back read race | 4 | 1 | 4 | addon (ADR-004) |
| `--prev-config` swapped after its read | 4 | 1 | 4 | plan backlog item 1 (W49) |
| A protected file or folder bind-mounted to or from the vault after start | 4 | 1 | 4 | W73 |
| A system call filter passes `RENAME_EXCHANGE` but rejects `RENAME_NOREPLACE`, so `mv` emulates no-replace after a passing probe | 4 | 1 | 4 | W78 |
| Busy folder: Sync writing makes moves answer `conflict` repeatedly | 2 | 2 | 4 | accepted; caller retries |
| Durability: tmpfs, or a call answering `cleanupFailed` | 3 | 1 | 3 | accepted; README |
| A mount placed at an unlisted path during a request sees, or stalls on, one open before the refusal | 3 | 1 | 3 | addon (N5) |
| Remount options change or FUSE reconnect inside a ready mount object | 2 | 2 | 4 | accepted |
| Stack or lazy detach after an open, within one read request | 2 | 1 | 2 | accepted |
| Whatever the operator mounts at a listed path is served at the next start | 4 | 1 | 4 | W72 |
| An alias or protected location the extent check cannot see (overlay layers, one share mounted through two protocols) | 4 | 1 | 4 | accepted; README |
| A network or FUSE mount reports one stat for two contents; a frontmatter limit misses | 4 | 1 | 4 | accepted; README |
| Dead shares hold both slots: every network or FUSE mount answers unavailable until they answer | 2 | 2 | 4 | W77 |
| A dead share stalls the whole service (a blocking call outside the slots) | 3 | 1 | 3 | W77 |
| `unmake` removes an empty folder another writer made at the same instant | 1 | 1 | 1 | accepted |

## Architecture rules

- Only `src/resolver/` opens a vault path; `src/write/` and `src/policy/`
  reach the vault through `anchor.ts`, the resolver's `entries` and
  `openStatus`. Guard: `fsCallsDuring` (`src/resolver/testing.ts`) records
  no vault path opened by absolute path during a fact probe; it sees
  Node `fs/promises` calls only, so each test also asserts the outcome.
- Every commit is followed by its anchor re-check (held folders, root in
  place, listed mount ID); nothing is unlinked unless proven the server's
  own inode with the expected revision under a private name. Guard: the
  item 2 and 3 tests, one per commit kind.
- Every opened folder and leaf is on its expected mount, and every commit
  stays on one mount and one `st_dev`; guard: TASK-011 AC-2, AC-11 to
  AC-14.

## Alternatives

Full comparison and risk rows: ADR-007. Summary, every option with the
same protocol (items 1-4, 6, 7):

| Design | Adds over C | Cost |
| --- | --- | --- |
| A. N-API addon: `openat2`, `renameat2`, `linkat`, `mkdirat`, `fsync`, `statx` | refusal before opening another mount's leaf; no-replace that fails closed on any file system; unique mount ID without holding; closes ADR-001's read race | ADR-004's build, signing, memory-safety review; ADR-004 forbids it before its revision |
| B. `node:ffi` to libc `openat2` (glibc 2.43, N4) or `syscall`, and `renameat2` | as A | experimental, build-dependent (N3), no errno contract, hand-written `open_how`; ADR-004 W3 rejected FFI |
| C. Node on `/proc/self/fd` anchors (recommended) | — | three more `mv` runs per folder move, one per update; `fdinfo` per opened entry; check after open; a held descriptor per listed mount |
| D. Keep today's code | nothing | every risk inherent |

Staged move, second pass: compare with the first pass (recommended) or
re-inspect and call `approve` again. Re-approving lets a late file through
in one call, but needs coverage at names that no longer exist (N17) and a
separate physical path for every check; comparing answers `conflict` and
the retry sees the file.

Mounts (item 5), any design above: M1 refuse every mount; M2 listed
mounts held by descriptor (W28 option C, recommended); M3 serve any mount,
checking only the path. ADR-007 compares them with risk rows.

## Data and security

No new data or storage; no network of its own. Displaced content (an
unproven undo, a staged folder after a crash, another writer's version in
an update conflict) lands under the `.trash/` of its own mount or at a
hidden `.gvm-` name in its folder, never served; the answer and the audit
record name the trash path, never content. Listing a mount makes the
server trust that file system's answers; README says so beside the
`mounts` key, and that a listed mount cannot be unmounted without `-l`
while the server runs.

## Rollout and rollback

Each slice is one commit and reverts alone. New refusals (`conflict` on
move and delete; unlisted, changed and closed mounts; `cross-mount` and
`read-only-mount`; a start refused for a root without native no-replace
or with a failed exchange probe)
appear in the audit log or at start. With `mounts` absent nothing new is
served: rolling back S6 or S7 only closes listed mounts again. A crash
during a staged move leaves the folder in the `.trash/<stamp>/<rel>` of its
mount; README states where to restore it and what a `.gvm-` file is.

## Verification

Deterministic hooks, no timing: each race step runs inside a writer or
resolver hook at the exact step (`afterInspect`, `afterStage`,
`afterVerify`, `afterSweep`, `afterCheck`, `afterCommit`, `afterPublish`,
`afterExchange`, `beforeSwapBack`, `syncOf`, `mountOf`, `slotCall`; the
fact store's `afterList`, `afterGit` and `afterCache`). Hooks prove the
order of states, not the absence of a race inside one system call, and
not durability across a power cut; each fix lands with a test that fails
on today's tree. Mount tests run without privileges: they inject
`mountOf`, `mountInfoOf` (raw `mountinfo` text) and `statfsOf` into the
anchor, because the test host refuses unprivileged user namespaces
(`writer.attack.test.ts:605`). One privileged evidence run, by the owner
on an Ubuntu host (W57), mounts tmpfs, ext4, xfs and btrfs loop images and
records the kernel's answers, one server process kept across a lazy
unmount, a stack during a write and a remount; `strace` shows each type's
`renameat2` flags and no fallback `renameat`. A type without a passing run
leaves the write allowlist (W76). Acceptance items: TASK-011.

## Open questions

- Owner: W47 (direction), W48 (W28 option C in writing), W49
  (`--prev-config`), W50 (exchange and R36), W51 (S1-S3 now), W52 and
  W54-W57 (mount behavior), W70 (root write types), W71 (hold listed
  mounts), W72 (trust at start), W73 (extent check on the root and
  protected files), W75 (R60 change for staging), W76 (write types bound
  to evidence), W77 (slots for network mounts), W78 (accepting C's
  impact-4 residuals).
- Git run in the held root through `/proc/self/fd/<root>` as its `cwd`:
  untested; belongs to ADR-004's revision.
