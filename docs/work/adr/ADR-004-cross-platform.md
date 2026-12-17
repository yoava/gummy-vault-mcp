# ADR-004 — Serving on macOS and Windows

**Status:** proposed (research draft, reworked after review, 2026-12-17)

## Context

Plan item 2: the server runs on macOS, Linux and Windows. Code citations are
to `r02-access-rules` at 7674b55. `LinuxResolver.create` and
`LinuxWriter.create` refuse other platforms (`src/resolver/resolver.ts:68`,
`src/write/writer.ts:169`) because every open, check and commit is anchored
on `/proc/self/fd` (ADR-001, ADR-002). Guarantees a port must keep:

- G1 No symlink, junction or other reparse point is followed in any path
  component; a served file has exactly one link (`resolver.ts:141`).
- G2 No escape from the root by a swap during resolution: each segment is
  opened relative to its held parent (`fd.ts:66-75`) and the opened file's
  kernel path is read back against the root (`resolver.ts:143`).
- G3 Atomic writes: synced temporary file, then `link` (create, never
  replaces) or `rename` (update); moves and deletes never replace or copy
  (`writer.ts:191-270`, `writer.ts:566-592`).
- G4 Each held folder, and the root, re-verified right before each commit
  (`writer.ts:405-411`).
- G5 Same mount: every opened folder on the root's mount (`fd.ts:96-101`,
  `writer.ts:400-402`).

Node 26 exposes no `openat`, `renameat2`, `linkat` or `fcntl` (absent from
F1's page). The attacker is the MCP caller, who controls path strings only;
a racing local process with the server's user is the residual case ADR-001
and ADR-002 accept (score 4).

Scales. Impact: 5 host compromise; 4 a file outside the root or outside
policy read or changed; 3 service lost, or a recoverable in-vault change
lost; 2 a request fails or degrades; 1 cosmetic. Probability, chance per
deployment-year: 1 under 1%, 2 1-10%, 3 10-30%, 4 30-70%, 5 over 70%.
Impact never changes with mitigation. Chances below combine impact-4+ rows
as 1 − Π(1 − p), p at 0.5, 5, 20, 50 and 85%.

## Facts

Checked 2026-12-17. "Local" means macOS 27.3 (xnu-13432.61.2), Node
v26.15.0: `evidence/run.sh` builds its own fixtures and prints every result
to `evidence/macos-probe-output.txt` ("out:N"); `evidence/run-verify.sh`
likewise to `evidence/macos-verify-output.txt` ("vout:N"). "xnu src" is
https://github.com/apple-oss-distributions/xnu/blob/xnu-12377.121.6/bsd/vfs/vfs_lookup.c.

- F1 Node `fs`: "On Windows, only `O_APPEND`, `O_CREAT`, `O_EXCL`, … are
  available"; "only the write permission can be manipulated"
  (https://github.com/nodejs/node/blob/v26.15.0/doc/api/fs.md 8972,
  9034-9037, 4211-4213).
- F2 libuv 1.52.1 (bundled in Node 26.15.0) passes flags to `open(2)`
  (`src/unix/fs.c` line 371), so raw macOS bits work from JavaScript
  (out:5-12). `fsync` tries `F_FULLFSYNC`, then silently `F_BARRIERFSYNC`,
  then `fsync` (lines 182-186), so durability is weaker on volumes without
  `F_FULLFSYNC`. https://github.com/libuv/libuv/blob/v1.52.1/src/unix/fs.c
- F3 SDK `sys/fcntl.h`: `O_RESOLVE_BENEATH` 0x1000 ("same value as FMARK",
  line 128), `O_UNIQUE` 0x2000 (FDEFER's value, line 129), `O_NOFOLLOW_ANY`
  0x20000000 (line 159). Local `man 2 open`: `O_NOFOLLOW_ANY` "do not follow
  symlinks in the entire path"; `O_UNIQUE` "ensure a file is opened only if
  it has a single hard link".
- F4 `renameatx_np` (`RENAME_EXCL`, `RENAME_NOFOLLOW_ANY`), `*at` flags
  and `F_GETPATH` 50 exist (SDK `sys/stdio.h` 35-40, `sys/fcntl.h`
  185-188); none is reachable from Node.
- F5 First macOS per feature: `distribution-macOS` tags pin xnu
  (https://github.com/apple-oss-distributions/distribution-macOS), read
  against each xnu tag's headers and `vfs_lookup.c`:

  | Feature | macOS | xnu |
  | --- | --- | --- |
  | `O_NOFOLLOW_ANY` | 11 | 7195 |
  | `AT_SYMLINK_NOFOLLOW_ANY`, `RENAME_NOFOLLOW_ANY` | 13 | 8792 |
  | `/.nofollow/`, `/.resolve/1/` prefixes, flag 1 only (vout:70-71; absent in 15.1) | 15.2 | 11215.61.5 |
  | `O_RESOLVE_BENEATH` (absent in 15.3, 11215.81.4) | 15.4 | 11417.101.15 |
  | `O_UNIQUE`, `AT_RESOLVE_BENEATH`, `RENAME_RESOLVE_BENEATH`, prefix flags 2-64 | 26.0 | 12377.1.9 |
  | `AT_UNIQUE` | 26.1 | 12377.41.6 |
  | prefix flags 128, 256 (`RESOLVE_VALIDMASK` 0x7F → 0x1FF, vout:64-69) | 26.4 | 12377.101.15 |
  | prefix `BENEATH` 0x200, `NOCROSSMOUNT` 0x400 (local SDK only, out:95-108) | 27 | unpublished |

- F6 Path prefixes (xnu src lines 402-445, 895-940): namei strips
  `/.nofollow/` or `/.resolve/<n>/` (decimal, checked against
  `RESOLVE_VALIDMASK`) from any path syscall and applies the flags:
  `NOFOLLOW_ANY` 1, `NODOTDOT` 2, `LOCAL` 4 ("prevent a path lookup into a
  network filesystem"), `UNIQUE` 32, `NOXATTRS` 64 ("named streams"); header
  `__APPLE_API_PRIVATE`, no man page. Local: `open`, `link`,
  `rename`, `unlink`, `mkdir`, `readdir` through a swapped-in symlink fail
  `ELOOP` and leave the outside untouched (out:42-49); `NOXATTRS` and
  `UNIQUE` fail `ENOTCAPABLE` (out:50, 53); an unknown flag fails `EINVAL`
  (out:57). `LOCAL` admits same-user msdos
  (FSKit), HFS+ and APFS disk images; `statfs` type tells them from `/`
  (24, 25, 26 against 26; vout:47-61). `LOCAL` on a network mount is
  unverified.
- F7 volfs (xnu src 459-529, `CONFIG_VOLFS`): `/.vol/<dev>/<ino>/<rel>` is
  translated to the inode's current path plus `<rel>`
  (`vfs_getrealpath_with_vp`, 492-507), then looked up, inside the same
  syscall; it needs `VFS_VGET` (msdos FSKit images lack it, vout:51). The
  comment "future versions of the OS may not support them" is in xnu-1228
  (macOS 10.5, vout:72-73) and volfs still works on 27.3. Local: `open`,
  `readdir`, `mkdir`, `rmdir`, `link` (`EEXIST`), `rename`, `unlink` work;
  `O_NOFOLLOW` on a symlink child fails `ELOOP` (out:23-32); the child of a
  folder moved out of the root still resolves (out:38); `realpath.native`
  fails on `/.vol` (out:33-34), `lstat` works (vout:19).
- F8 Named forks: with `chdir(root)` and
  `O_RESOLVE_BENEATH|O_NOFOLLOW_ANY|O_UNIQUE`, `a/b/fork.md/..namedfork/rsrc`
  opens; `fstat` says regular, nlink 1, the data file's inode; the bytes are
  the fork (out:12). An `O_DIRECTORY` open of `fork.md` and
  `realpath.native` of the fork path fail `ENOTDIR` (out:18-19, 26). Today's
  views refuse it first: `folderRule` returns "dot" for a segment starting
  with "." (`src/policy/vault.ts:49`), checked (`vault.ts:54`) before the
  only `openStatus` call (`vault.ts:56`); `write-view.ts` uses the same
  rules. `validSegment` alone accepts it (`fd.ts:13-21`).
- F9 Other local behavior: `..` fails `ENOTCAPABLE` and a symlink at any
  position `ELOOP` under the M1 flags (out:6-10); a FIFO opens even with
  `O_UNIQUE`, and `fstat` shows a FIFO (out:11); APFS opens `A/B/ONE.MD`,
  `private/x.md` for `Private/x.md` and an NFC request for an NFD name
  (out:13-15); `realpath.native` returns on-disk case and NFD bytes, so
  `realpath.native(p) === p` refuses aliases (out:16-17, 81-82); with the
  root renamed, cwd-relative opens still work and
  `lstat("/.nofollow/<old root>")` fails `ENOENT` (out:60-61);
  `rename(2)` of a folder replaces an empty folder (out:83-84). Node's
  `statfs` gives only `f_type` (`man 2 statfs`: reserved; out:91-94).
- F10 `RESOLVE_BENEATH` in xnu refuses an absolute path, `..` at the start
  vnode and absolute symlinks (xnu src lines 604-618, 1538-1543, 1607, 1957,
  2189); it has no rename-race check like Linux `openat2`.
- F11 `process.chdir` "not available in Worker threads"; `process.getuid`
  "not available on Windows"; "`'SIGTERM'` is not supported on Windows"
  (https://github.com/nodejs/node/blob/v26.15.0/doc/api/process.md 1017,
  2526, 681); Windows `net` paths are named pipes (`net.md` 58-59).
- F12 libuv `src/win/fs.c` at v1.52.1: share mode 0 only with
  `UV_FS_O_EXLOCK` 0x10000000 (509-512; `include/uv/win.h` 692); `open`
  never sets `OPEN_REPARSE_POINT` (610), `lstat` does (2217); `st_dev` is
  `VolumeSerialNumber.LowPart` (1908); an access-denied path `stat` reports
  nlink 1 (2184); `rename` replaces (2334). Node's exclusive create follows
  a dangling symlink (fs-safe security model 117-128; unverified locally).
  https://github.com/libuv/libuv/blob/v1.52.1/src/win/fs.c
- F13 Win32, under https://learn.microsoft.com/en-us/windows/win32/:
  `NtCreateFile` resolves names relative to `RootDirectory`;
  `FILE_OPEN_REPARSE_POINT` bypasses reparse processing
  (`api/winternl/nf-winternl-ntcreatefile`). Without `FILE_SHARE_DELETE` no
  one can open for delete, which covers rename
  (`api/fileapi/nf-fileapi-createfilew`). `ReplaceIfExists` FALSE fails on
  an existing target (`api/winbase/ns-winbase-file_rename_info`).
  `FileRenameInfoEx`, `FileIdInfo` (128-bit), `FileCaseSensitiveInfo`; no
  link class (`api/minwinbase/ne-minwinbase-file_info_by_handle_class`).
  Only name surrogates represent "another named entity"
  (`api/winnt/nf-winnt-isreparsetagnamesurrogate`); placeholders carry
  `IO_REPARSE_TAG_CLOUD_*` (`fileio/reparse-point-tags`). Reserved names,
  trailing dot or space, 8.3 aliases, case-insensitive default
  (`fileio/naming-a-file`).
- F14 WSL: store files on the side of the tool that uses them; Windows
  drives appear under `/mnt/c`
  (https://learn.microsoft.com/en-us/windows/wsl/filesystems). Linux
  `statfs` magic: ext4 0xef53, btrfs 0x9123683e, xfs 0x58465342, 9p
  0x01021997, CIFS 0xff534d42, SMB2 0xfe534d42, NFS 0x6969, FUSE 0x65735546
  (https://man7.org/linux/man-pages/man2/statfs.2.html).
- F15 GitHub runners: `macos-15`, `macos-26`, `xcode-27` (no `macos-27`),
  `windows-2025`, `windows-11-arm`; Windows runs "as administrators with
  User Account Control (UAC) disabled"; free on public repositories.
  https://docs.github.com/en/actions/reference/runners/github-hosted-runners

- F16 Anchored form `/.resolve/<n>/.vol/<dev>/<rootIno>/<rel>`: symlinks,
  two-link files and four fork spellings refused (vout:10-16);
  `..` leaves the root (vout:17) unless `NODOTDOT` (vout:32-33); `mkdir`,
  `rmdir`, `link` (no-replace), `rename`, `unlink`, `readdir`, `lstat` and
  `O_CREAT|O_EXCL` work (vout:18-24, 35-36). With another tree moved to the
  root path, plain M5 serves its bytes and passes both checks (vout:5-6);
  the anchored form still reads the vault and the root check fails
  (vout:25-27); after the root moves, the anchor follows it (vout:28-29).
  A 1040-byte absolute path fails plain and in `realpath.native`
  (`ENAMETOOLONG`); its 1001-byte anchored form opens (vout:39-43).

## Options considered

### macOS

Shared by M1, M4 and M5: the root is `realpath.native` once at start
(`/var` is a symlink, which every no-follow call refuses); `validSegment` refuses segments
starting with `..` (F8); served opens and write parents need
`realpath.native(abs) === abs` (F9), so notes whose absolute path exceeds
1024 bytes are refused (F16); root dev/ino against
`lstat("/.nofollow/<root>")` per request and commit (F9); a root is refused
unless `statfs(root).type === statfs("/").type`, compared on the same boot
(F6); a self-test in a hidden folder inside the vault expects every refusal
relied on, else no start; `fstat` checks stay (`resolver.ts:132-153`).
Folder moves `mkdir` the target, then `rename` onto it (F9); file moves
`link`, then `unlink`. Updates by rename drop target xattrs, as on Linux.

#### M0. Stay Linux-only on macOS

Nothing served, nothing at risk. Value lost: no macOS host; the owner cannot
run the product end to end on the macOS machine he develops on.

#### M5. No-follow prefix over a volfs root anchor (recommended)

- Every call names `/.resolve/<n>/.vol/<dev>/<rootIno>/<rel>` (F16): file
  opens `n` = 103 (`NOFOLLOW_ANY|NODOTDOT|LOCAL|UNIQUE|NOXATTRS`) with
  `O_NOFOLLOW_ANY|O_NONBLOCK`; folder opens, `link`, `rename`, `unlink`,
  `mkdir`, `rmdir`, `readdir`, `lstat` `n` = 71 (without `UNIQUE`). No
  `chdir`. Rejected variant, plain M5: the same flags on `<root>/<rel>`;
  a tree substituted at the root path is served and passes every check
  (vout:5-6).
- G1: kernel refusal at every component of every syscall (vout:10-17,
  32-33).
- G2: the open's window is one syscall (F7); after it, `fstat` dev/ino must
  equal the anchored `lstat` (vout:26) and the exact-name check passes. A
  substituted root fails the root check (vout:27).
- G3: temporary file `O_CREAT|O_EXCL|O_NOFOLLOW_ANY` (vout:24), `fsync`
  (F2), `link` for create (`EEXIST`, vout:36), `rename` for update.
- G4: each held folder's anchored `lstat` against its fd's `fstat`, plus
  the root check. After G4, an ancestor change can redirect a commit only
  to another folder beneath the root inode.
- G5: `st_dev` of every held folder and served file equals the root's (a
  same-user disk-image mount has its own, review p4).
- Floor 26.0 (`NODOTDOT`, `LOCAL`, `UNIQUE`, `NOXATTRS`, F5): on
  15.2-15.7 the xnu source refuses flags other than 1 with `EINVAL`
  (vout:70-71); below 15.2 the prefix is an absent folder (inferred). No
  volfs (msdos FSKit, vout:51): `ENOENT`. The self-test refuses all three;
  no fallback to plain M5, which would bring back the substitution row.
- Costs: about 350 changed lines (inferred), no dependency, two private
  interfaces gated by the self-test. Multi-root and worker threads work.

| Risk (M5) | I | Inh. P | Inh. | Mitigation | Res. P | Res. |
| --- | --- | --- | --- | --- | --- | --- |
| Named fork read under a path policy never sees (F8) | 4 | 3 | 12 | `..` refusal, `NOXATTRS` (vout:13-16); views already refuse (F8) | 1 | 4 |
| A symlink in the vault is followed out | 4 | 3 | 12 | `NOFOLLOW_ANY` on every syscall; self-test | 1 | 4 |
| Racer moves an ancestor out between open and read | 4 | 2 | 8 | one-syscall window; anchored read-back | 1 | 4 |
| Tree substituted at the root path is served (F16) | 4 | 2 | 8 | root-inode anchor; root check | 1 | 4 |
| Commit lands elsewhere via an ancestor changed after G4 | 4 | 2 | 8 | G4 per commit; anchored path | 1 | 4 |
| Case or Unicode alias reaches a file under an unchecked spelling | 4 | 3 | 12 | `realpath.native` equality | 1 | 4 |
| Network, FUSE or non-APFS root (server-side links, weak sync) | 4 | 2 | 8 | `LOCAL`; `statfs` type equals `/` (vout:47-61) | 1 | 4 |
| Private prefix or volfs changes meaning and stops refusing | 4 | 2 | 8 | self-test in the vault at every start | 1 | 4 |
| Moved root keeps serving (anchor follows it, vout:28) | 3 | 2 | 6 | root dev/ino per request and commit | 1 | 3 |
| Private prefix removed: macOS service lost | 3 | 2 | 6 | self-test fails closed | 2 | 6 |
| volfs removed: macOS service lost (F7) | 3 | 2 | 6 | self-test fails closed | 2 | 6 |
| Durability weaker without `F_FULLFSYNC` (F2) | 3 | 2 | 6 | root type equals `/` (APFS) | 1 | 3 |
| Folder move replaces an empty folder (F9) | 2 | 3 | 6 | `mkdir` claim, then `rename` | 1 | 2 |
| Crash between `link` and `unlink` leaves two links | 2 | 2 | 4 | nlink check refuses serving until fixed | 2 | 4 |
| Notes with an absolute path over 1024 bytes unservable (F16) | 2 | 2 | 4 | clean refusal; `ENAMETOOLONG` test | 2 | 4 |
| FIFO or device stalls a read (F9) | 2 | 2 | 4 | `O_NONBLOCK`, `fstat` type | 1 | 2 |

Highest 12 inherent, 6 residual. Impact-4+ chance: 60% inherent, 4%
residual (plain M5: substitution residual 4×2=8, chance 8%).

#### M4. Per-folder volfs anchors

- Mirrors Linux: folders held by inode; each segment opened as
  `/.resolve/71/.vol/<dev>/<parentIno>/<seg>` (files 103); mutations named
  through held folders (F7). G1 holds; G2 has a one-syscall window per
  segment and M5's anchored read-back (`lstat` works on `/.vol`, F7); an
  in-vault ancestor rename between calls does not redirect later segments.
- Floor, interfaces and self-test as M5. About 400 lines (inferred).
- Risk rows as M5, plus a reused inode naming another held folder, 4×1=4
  both (APFS reuse unverified). Highest 12 inherent, 6 residual; chance
  61% inherent, 4% residual.
- Versus M5: same interfaces and residuals; finer anchoring that only
  changes where an in-vault move sends a commit (both stay beneath the
  root), for more code and one more row. M5 is simpler at equal risk.

#### M1. `chdir(root)` and relative opens with `O_RESOLVE_BENEATH`

`chdir` holds the root vnode, so relative opens survive a substituted root
path (out:60; substitution inferred) like M5's anchor. M1 trades worker threads (F11), multi-root
and a guard on later `process.chdir` (configured paths asserted absolute
first, `config.ts:114`) for that anchoring, which M5 gets without `chdir`;
`O_RESOLVE_BENEATH` adds only defense in depth (F10). Risk rows as M5 plus
"a dependency changes the cwd", 4×2=8 → 4×1=4. Dominated by M5; it was not
dominated by plain M5.

#### M2. Native addon: descriptor-relative calls

- N-API addon: `openat` with `O_RESOLVE_BENEATH|O_NOFOLLOW_ANY`,
  `F_GETPATH`, `renameatx_np(RENAME_EXCL|RENAME_NOFOLLOW_ANY)`, `linkat`,
  `unlinkat`, `mkdirat` on held fds (F4). Same addon can carry Linux
  `openat2` (plan item 5). Holds G1-G5 with true no-replace moves; races
  remain detection-only (F10).
- Costs: per-platform builds, prebuilt binaries, arm64 signing (inferred),
  memory-safety review; about 600 lines (inferred).

| Risk (M2) | I | Inh. P | Inh. | Mitigation | Res. P | Res. |
| --- | --- | --- | --- | --- | --- | --- |
| Memory-safety bug in the addon | 4 | 2 | 8 | small surface, ASan, fuzzing, cross-family review | 1 | 4 |
| Commit lands elsewhere after G4 | 4 | 2 | 8 | descriptor-relative commit | 1 | 4 |
| Binary missing for a host | 3 | 3 | 9 | prebuilt per target; refuse start | 1 | 3 |

#### M3. `@openclaw/fs-safe` 0.29.0

Rust addon; calls its own macOS mode "best-effort" (security model line
316). Fails the maturity screen (0.x, 42 releases in 90 days). Rejected;
useful as a reference.

### Windows

#### W0. Stay Linux-only; WSL 2 is the supported Windows setup

G1-G5 hold on a WSL ext4 root. Roots are refused unless `statfs` type is
ext4, btrfs or xfs (F14): a `/mnt/c` vault (9p) fails closed, and on native
Linux CIFS, NFS and FUSE roots are refused too (behavior change). Cost:
documentation, the allowlist, one WSL check. Value lost: no native Windows
service.

| Risk (W0) | I | Inh. P | Inh. | Mitigation | Res. P | Res. |
| --- | --- | --- | --- | --- | --- | --- |
| `/mnt/c` vault served with untested semantics | 4 | 3 | 12 | fs-type allowlist | 1 | 4 |
| Obsidian over `\\wsl.localhost` is slow or fails | 2 | 3 | 6 | documented | 3 | 6 |

#### W1. Pure Node: per-segment `lstat` checks

`lstat` each segment, open the full path, compare `fstat` identity with a
second walk. G1 is detected, never prevented (F12).

| Risk (W1) | I | Inh. P | Inh. | Mitigation | Res. P | Res. |
| --- | --- | --- | --- | --- | --- | --- |
| Junction swapped in during a request is followed out | 4 | 4 | 16 | two `lstat` walks, identity compare | 2 | 8 |
| Exclusive create follows a dangling symlink (F12) | 4 | 2 | 8 | `lstat` leaf first (racy) | 2 | 8 |
| ADS, 8.3 alias or reserved name reaches unchecked bytes | 4 | 3 | 12 | refusal (Breaks 5), exact name | 1 | 4 |
| A move replaces a file (`MOVEFILE_REPLACE_EXISTING`) | 3 | 3 | 9 | existence check | 2 | 6 |

#### W1b. Pure Node with `UV_FS_O_EXLOCK` pins

Open the root and each ancestor with bit 0x10000000 (share mode 0, F12;
Node passing the raw bit is inferred) and compare each handle's FileId with
`lstat`'s (F12): a junction mismatches and a pinned folder cannot move.
Prevention with no addon, if a probe confirms it. Cost: the pin fails while
any process holds the folder open (Obsidian's watcher, Explorer, indexer,
antivirus) and blocks them during a request.

| Risk (W1b) | I | Inh. P | Inh. | Mitigation | Res. P | Res. |
| --- | --- | --- | --- | --- | --- | --- |
| Junction swapped in during a request | 4 | 4 | 16 | pins and FileId compare (to probe) | 1 | 4 |
| Pin fails while Obsidian watches the root: no service | 3 | 4 | 12 | bounded retry, then refuse | 4 | 12 |
| Exclusive create follows a dangling symlink | 4 | 2 | 8 | parent pinned; `lstat` leaf first | 1 | 4 |
| ADS, 8.3 alias or reserved name | 4 | 3 | 12 | refusal, exact name | 1 | 4 |

#### W2. Native helper: handle-relative opens (recommended after W0)

- N-API addon (M2's build). Each segment: `NtCreateFile`, `RootDirectory`
  = held parent, one-component name, `FILE_OPEN_REPARSE_POINT`,
  `FILE_COMPLETE_IF_OPLOCKED` (refuse on a break in progress), no
  `OBJ_CASE_INSENSITIVE`. Refuse name surrogates; reopen other tags
  (placeholders, dedup, WOF) relative to the same parent without
  `FILE_OPEN_REPARSE_POINT` and require the same FileId (F13). Folders held
  without `FILE_SHARE_DELETE`. Read-back by `GetFinalPathNameByHandleW`,
  ordinal compare. Identity by `FileIdInfo`, not libuv `st_dev` (F12).
  Create: `FILE_CREATE` temporary, then `FileRenameInfoEx` no-replace;
  update replaces; moves and trash no-replace.
- Holds G1, G2 (ancestors cannot move), G3 (NTFS rename atomicity
  inferred), G4, G5. About 800 lines of C++ (inferred), x64 and arm64,
  owner and ACL checks (Breaks 8).

| Risk (W2) | I | Inh. P | Inh. | Mitigation | Res. P | Res. |
| --- | --- | --- | --- | --- | --- | --- |
| Memory-safety bug in the helper | 4 | 2 | 8 | small surface, ASan, fuzzing, cross-family review | 1 | 4 |
| ADS, 8.3, reserved name, case or per-folder case sensitivity | 4 | 3 | 12 | refusal; ordinal read-back; `fold` property test | 1 | 4 |
| FileId collision (64-bit truncation on ReFS) | 4 | 2 | 8 | `FileIdInfo` | 1 | 4 |
| Cloud placeholder or dedup file refused or hydrated | 3 | 4 | 12 | name-surrogate-only refusal, FileId reopen | 1 | 3 |
| Oplock stalls the threadpool | 3 | 2 | 6 | `FILE_COMPLETE_IF_OPLOCKED` | 1 | 3 |
| Binary missing for a host | 3 | 3 | 9 | prebuilt per target; refuse start | 1 | 3 |
| Pins make Obsidian's rename fail during a request | 2 | 3 | 6 | hold only for the request | 2 | 4 |
| Antivirus causes sharing violations | 2 | 3 | 6 | bounded retry, then refuse | 2 | 4 |

#### W3. FFI instead of an addon (`koffi` 3.5.0)

W2's calls from TypeScript. One maintainer, no provenance, an install
script to review; hand-written `OBJECT_ATTRIBUTES` layouts move
memory-safety risk out of the compiler's view. Not chosen.

## Decision (draft)

- macOS: M5, floor macOS 26.0. Beats M0 by serving at all; plain M5 by
  resisting root substitution (F16); M4 by less code at equal risk; M1 by
  the same anchoring without the cwd limits; M2 by needing no build now; M3
  fails the screen. M2 follows with the Linux `openat2` helper (plan item
  5).
- Windows: W0 now; W2 next, unless the W1b probe shows pins coexist with
  Obsidian, which would make W1b the cheaper path. W1 cannot keep G1.
- Components: `src/resolver/darwin.ts` (reads by anchored path),
  `src/write/darwin.ts` (writes by anchored path), `src/fs/platform.ts`
  (picks one, runs the self-test), `src/fs/root-type.ts` (refuses non-local
  roots), later `native/`.

## Order of work

1. Platform-neutral fail-closed fixes, Linux included: `..`-prefixed and
   Windows-reserved segments (Breaks 5), flag assertion (Breaks 2), root
   fs-type allowlist (Breaks 12), attack test for the fork path.
2. macOS walking skeleton on `macos-26`: self-test, `DarwinResolver`,
   read-only list, search and read end to end, with root-substitution and
   `ENAMETOOLONG` refusal tests; a `macos-15` job proves the clean refusal.
   Only the self-test gates macOS 27 (no runner, F15).
3. `DarwinWriter` with the attack suite; the `strace` case
   (`writer.attack.test.ts:254`) becomes a never-replace test.
4. W0 documentation and WSL check; `windows-2025` proves the clean refusal.
5. W1b probe on `windows-2025` (pins, FileId compare, a watcher holding the
   root); decides W1b or W2.
6. W2: resolver, then writer; attacker steps as a created standard user.
7. Linux `openat2` and M2 in the same addon.

## What else breaks off Linux

| # | Where | Problem | Fix |
| --- | --- | --- | --- |
| 1 | `src/resolver/fd.ts:31-33`, `fd.ts:53`, `resolver.ts:143`, `writer.ts:409`, `writer.ts:415`, `writer.ts:445` | `/proc/self/fd` paths and read-back | per-platform implementation |
| 2 | `src/resolver/fd.ts:4-6` | On Windows `O_NOFOLLOW`, `O_DIRECTORY`, `O_NONBLOCK`, `O_NOCTTY` are undefined (F1); `x \| undefined` is `x`, so no-follow drops silently; reused by `src/policy/facts.ts:300-301`, `src/audit/file-audit.ts:30-37` | assert every flag is a number at load |
| 3 | `src/resolver/fd.ts:96-101`, `writer.ts:614-619` | `mnt_id` from `/proc/self/fdinfo`; umask from `/proc/self/status` | `st_dev` (macOS), `FileIdInfo` volume (Windows); `process.umask()` once at start |
| 4 | `src/write/writer.ts:99`, `writer.ts:574`, `writer.ts:596-611` | GNU `mv` on `/proc/self/fd/3`; macOS `/bin/mv` is BSD, so writes refuse start | M5 `link`, `mkdir` claim, `rename`; W2 `FileRenameInfoEx` |
| 5 | `src/resolver/fd.ts:10`, `fd.ts:13-21` | Accepts `..namedfork` (F8), `:` (ADS), trailing dot or space, `NUL.md`, 8.3 aliases (F13); the Windows ones are parity issues with Explorer and Obsidian under W2, not escapes | refuse on every platform |
| 6 | `src/view/grants.ts:107-113`, `src/view/fold.ts:6-7`, ADR-003 line 186, `src/policy/facts.ts` `#checkAttr` | APFS and NTFS are case-insensitive; APFS matches NFC to NFD (F9); policy and `git check-attr` see the requested spelling | exact on-disk name on reads and write parents (M5, W2); `fold` property test including per-folder case sensitivity |
| 7 | `src/policy/facts.ts:567-575`, `facts.ts:262-280` | git env `GIT_CONFIG_GLOBAL=/dev/null`, `PATH` `/usr/bin:/bin`, drops Windows `SystemRoot` and `Path` (inferred to break git); `gitCryptMention` walks with `readdir`/`join` | `os.devNull`; pass `SystemRoot`/`Path`; walk through the resolver |
| 8 | `src/fs/owner.ts:8`, `owner.ts:11`; callers `src/config/accepted.ts:55`, `accepted.ts:100`, `src/audit/file-audit.ts:179` | `process.getuid` absent on Windows (F11); mode bits synthesized (F1); fails closed | owner SID and DACL check in the W2 addon |
| 9 | `src/cli.ts:302-311` | `SIGTERM` never raised on Windows (F11); a torn audit tail blocks start (`file-audit.ts:45`, `file-audit.ts:166`) | console-close and service-stop handlers; explicit torn-tail repair |
| 10 | `src/audit/file-audit.ts:10`, `file-audit.ts:30-37` | Windows drops `O_NOFOLLOW`, `O_NONBLOCK`, mode 0600; exclusive create follows a dangling symlink (F12) | Breaks 2; open through the W2 addon; ACL check |
| 11 | `src/http/listen.ts:56-64`, `src/config/config.ts:242-243` | Unix socket with umask and `chmod`; Windows `listen(path)` is a named pipe | loopback TCP or a pipe with an ACL; refuse `socketMode` |
| 12 | `src/resolver/resolver.ts:98`, `writer.ts:408`, `config.ts:114`, `config.ts:442` | `${root}/${rel}` comparisons; `\`, drive letters, `\\?\`; network roots on every platform (SMB follows server-side links unseen) | one platform path function; fs-type allowlist (Linux), `LOCAL` and `statfs` type equal to `/` (macOS), local-volume check (Windows) |
| 13 | `src/config/accepted.ts:73`, `accepted.ts:77` | `mkdir` 0700 and `open` 0600 ignored on Windows; exclusive create as row 10 | ACL check; W2 create |
| 14 | `src/resolver/resolver.test.ts:9-17`, `src/write/writer.attack.test.ts:30-50`, `.github/workflows/ci.yml:17` | suites skip off Linux; CI is Ubuntu only | port suites; CI matrix (Order of work 2, 4) |

`writer.ts:331` already strips `:` from trash names.

## Dependency screen (registry, 2026-12-17)

| Package | Version | License | Published | Provenance | Install script | Verdict |
| --- | --- | --- | --- | --- | --- | --- |
| `node-addon-api` (dev, header-only) | 8.9.2 | MIT | 2026-08-12 | yes | none | passes pending code read (W2) |
| `node-gyp` (build tool) | 13.2.0 | MIT | 2026-12-09 | yes | none | 10 dependencies to screen; CI only |
| `koffi` | 3.5.0 | MIT | 2026-12-09 | no | yes | install script review; one maintainer |
| `@openclaw/fs-safe` | 0.29.0 | MIT | 2026-12-05 | yes | none | fails maturity (0.x) |

M5 and W0 need no dependency. Load a prebuilt `.node` by path; no loader
package.

## Overall risk

Recommended now (M5, W0): highest 12 inherent, 6 residual (loss of a
private macOS interface, W0's Obsidian row). Impact-4+ chance per year: 68%
inherent, 4% residual; with W2 later, 77% and 6%. Value lost by M0 and W0 alone: no macOS host,
no end-to-end run on the owner's development machine.

## Consequences

- Easier: macOS hosting and testing; non-local roots refused everywhere.
- Harder: three implementations behind one interface; two private macOS
  interfaces (prefix, volfs); a native Windows build later.
- Locked in: the self-test gate; exact on-disk names as the only names
  policy sees; macOS 26.0 floor.
- Open (unverified): `LOCAL` and `statfs` type on SMB, NFS and macFUSE
  mounts; APFS inode reuse (M4 only); W1b pins with
  Node's raw flag bit; NTFS rename atomicity and directory flush; Node's
  Windows dangling-symlink create (F12); `koffi` under `--ignore-scripts`.
