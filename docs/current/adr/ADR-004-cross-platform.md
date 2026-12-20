# ADR-004 — Serving on macOS and Windows

**Status:** accepted (2026-12-17)

## Context

Plan item 2: the server runs on macOS, Linux and Windows. Code citations are
to `r02-access-rules` at 7674b55. `LinuxResolver.create` and
`LinuxWriter.create` refuse other platforms (`src/resolver/resolver.ts:68`,
`src/write/writer.ts:169`) because every open, check and commit is anchored
on `/proc/self/fd` (ADR-001, ADR-002). Guarantees a port must keep, at
parity with Linux:

- G1 No symlink, junction or other reparse point is followed in any path
  component; a served file has exactly one link (`resolver.ts:141`).
- G2 No escape from the root by a swap during resolution: each segment is
  opened relative to its held parent (`fd.ts:66-75`) and the opened file's
  kernel path is read back against the root (`resolver.ts:143`).
- G3 Atomic writes: synced temporary file, then `link` (create, never
  replaces) or `rename` (update); moves and deletes never replace or copy
  (`writer.ts:191-270`, `writer.ts:566-592`).
- G4 Each held folder, and the root, re-verified right before each commit,
  and the commit names its target relative to the held folder
  (`writer.ts:405-411`), so a commit is bound to the verified folder.
- G5 Same mount: every opened folder on the root's mount (`fd.ts:96-101`,
  `writer.ts:400-402`).

Node 26 exposes no `openat`, `renameat2` or `linkat` (absent from F1's
page). The attacker is the MCP caller, who controls path strings only; a
racing local process with the server's user is the residual case ADR-001
and ADR-002 accept (score 4), and only for the residual risks they list.

Scales. Impact: 5 host compromise; 4 a file outside the root or outside
policy read or changed; 3 service lost, or a recoverable in-vault change
lost; 2 a request fails or degrades; 1 cosmetic. Probability, chance per
deployment-year: 1 under 1%, 2 1-10%, 3 10-30%, 4 30-70%, 5 over 70%.
Impact never changes with mitigation. Impact-4+ chances are given as a
range and a scenario: the range runs from the largest row's p to Σp
(capped at 100%) and holds whatever the overlap between rows; the
scenario, 1 − Π(1 − p), assumes the rows independent. p is 0.5, 5, 20,
50 and 85% for P1-P5. Rankings rest on the ranges.

## Facts

Checked 2026-12-17. "Local" means macOS 27.3 (xnu-13432.61.2), Node
v26.15.0: `evidence/run.sh` builds its own fixtures and prints every result
to `evidence/macos-probe-output.txt` ("out:N"); `evidence/run-verify.sh`
to `evidence/macos-verify-output.txt` ("vout:N"); `rework2/run.sh` to
`rework2/rework2-output.txt` ("rout:N"). "xnu src" is
https://github.com/apple-oss-distributions/xnu/blob/xnu-12377.121.6/bsd/vfs/vfs_lookup.c
(macOS 26.x); "xnu 26.0" is the same file at `xnu-12377.1.9`.

- F1 Node `fs`: "On Windows, only `O_APPEND`, `O_CREAT`, `O_EXCL`, … are
  available"; "only the write permission can be manipulated"
  (https://github.com/nodejs/node/blob/v26.15.0/doc/api/fs.md 8972,
  9034-9037, 4211-4213).
- F2 libuv 1.52.1 (bundled in Node 26.15.0) passes flags to `open(2)`
  (`src/unix/fs.c` line 371), so raw macOS bits work from JavaScript
  (out:5-12). `fsync` tries `F_FULLFSYNC`, then `F_BARRIERFSYNC`, then
  `fsync` and reports none of the fallbacks (lines 182-186), so JavaScript
  cannot tell whether a write reached stable storage.
  https://github.com/libuv/libuv/blob/v1.52.1/src/unix/fs.c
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
  | `BENEATH` 0x200, `NOCROSSMOUNT` 0x400 (local SDK header only, out:95-108; exercised only on an ordinary file, out:92) | 27 | unpublished |

  Feature floors are source evidence; every operation result is from 27.3.
- F6 Path prefixes (xnu src lines 402-445, 897-935): namei strips
  `/.nofollow/` or `/.resolve/<n>/` (decimal, checked against
  `RESOLVE_VALIDMASK`) from any path syscall and applies the flags:
  `NOFOLLOW_ANY` 1, `NODOTDOT` 2, `LOCAL` 4 ("prevent a path lookup into a
  network filesystem"), `UNIQUE` 32, `NOXATTRS` 64 ("named streams"); header
  `__APPLE_API_PRIVATE`, no man page. A prefix is recognized only at the
  start of an absolute path (line 903), so a cwd-relative call cannot carry
  it. `UNIQUE` is checked at lookup, not on the opened file. Local: `open`,
  `link`, `rename`, `unlink`, `mkdir`, `readdir` through a swapped-in
  symlink fail `ELOOP` and leave the outside untouched (out:42-49);
  `NOXATTRS` and `UNIQUE` fail `ENOTCAPABLE` (out:50, 53); an unknown flag
  fails `EINVAL` (out:57). `LOCAL` admits same-user msdos (FSKit), HFS+ and
  APFS disk images; `statfs` type tells them from `/` (24, 25, 26 against
  26; vout:47-61). `LOCAL` on a network mount is unverified.
- F7 volfs (`CONFIG_VOLFS`). With a suffix, `/.vol/<dev>/<ino>/<rel>` is a
  path rewrite: the kernel builds the inode's absolute path, releases the
  vnode, appends `<rel>` and looks the string up from `/` (xnu 26.0 lines
  2424-2425; xnu src 476-507, 2557-2563). Only a suffix-free
  `/.vol/<dev>/<ino>` keeps the vnode and fails `ENOENT` unless the lookup
  ends on it (xnu src 515-526, 752-758). An `ENOENT` is retried up to 5
  times (xnu src 112, 865-870). It needs `VFS_VGET` (msdos FSKit images
  lack it, vout:51). The comment "future versions of the OS may not support
  them" dates from xnu-1228 (macOS 10.5, vout:72-73). Local: `open`,
  `readdir`, `mkdir`, `rmdir`, `link` (`EEXIST`), `rename`, `unlink` work;
  the child of a folder moved out of the root still resolves (out:38);
  with an ancestor of the root not searchable, suffixed and suffix-free
  forms fail `EACCES` like the plain path (rout:25-28), consistent with a
  path walk; under a racer exchanging the root with another tree by
  `renamex_np(RENAME_SWAP)`, plain paths reached the other tree in 50% of
  opens while 0 of 1.3 million anchored opens and 0 of 266,000 anchored
  creates did (rout:14-21; four plain renames, rout:1-11, likewise). The window the source shows is not observed on
  27.3 and is unmeasured on 26.x; nothing documents its absence.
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
  (out:13-15); `realpath.native` returns on-disk case and NFD bytes
  (out:16-17, 81-82); `validSegment` refuses a non-NFC segment
  (`fd.ts:19`), so an NFD on-disk name can never equal a request; with the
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
  calls `CreateFileW` without `FILE_FLAG_OPEN_REPARSE_POINT` (612), so an
  ancestor opened to pin it has already followed a junction; `lstat` sets
  it (2217); `st_dev` is `VolumeSerialNumber.LowPart` (1908); an
  access-denied path `stat` reports nlink 1 (2184); `rename` replaces
  (2334). Node's exclusive create follows a dangling symlink (fs-safe
  security model 117-128; unverified locally).
  https://github.com/libuv/libuv/blob/v1.52.1/src/win/fs.c
- F13 Win32, under https://learn.microsoft.com/en-us/windows/win32/:
  `NtCreateFile` resolves names relative to `RootDirectory`;
  `FILE_OPEN_REPARSE_POINT` bypasses reparse processing;
  `FILE_COMPLETE_IF_OPLOCKED` completes "with an alternate success code of
  `STATUS_OPLOCK_BREAK_IN_PROGRESS`"; with `FILE_DIRECTORY_FILE` the only
  compatible options listed are the synchronous-I/O flags,
  `FILE_WRITE_THROUGH`, `FILE_OPEN_FOR_BACKUP_INTENT` and
  `FILE_OPEN_BY_FILE_ID` (`api/winternl/nf-winternl-ntcreatefile`). Without
  `FILE_SHARE_DELETE` no one can open for delete, which covers rename
  (`api/fileapi/nf-fileapi-createfilew`). `FILE_RENAME_INFO`:
  `ReplaceIfExists` is for `FileRenameInfo`, `Flags` for
  `FileRenameInfoEx` (`api/winbase/ns-winbase-file_rename_info`); with a
  `RootDirectory` handle "the file name itself must be a simple file
  name", and a target with open handles cannot be replaced
  (https://learn.microsoft.com/en-us/windows-hardware/drivers/ddi/ntifs/ns-ntifs-_file_rename_information).
  `FileStandardInfo.NumberOfLinks`, `FileIdInfo` (128-bit),
  `FileCaseSensitiveInfo` (`api/minwinbase/ne-minwinbase-file_info_by_handle_class`).
  Only name surrogates represent "another named entity"
  (`api/winnt/nf-winnt-isreparsetagnamesurrogate`); placeholders carry
  `IO_REPARSE_TAG_CLOUD_*` (`fileio/reparse-point-tags`). Reserved names,
  trailing dot or space, 8.3 aliases, case-insensitive default
  (`fileio/naming-a-file`).
- F14 WSL: store files on the side of the tool that uses them; Windows
  drives appear under `/mnt/c`
  (https://learn.microsoft.com/en-us/windows/wsl/filesystems); "any Windows
  app accessing Linux files will have the same permissions as the default
  user" (https://learn.microsoft.com/en-us/windows/wsl/file-permissions).
  Linux `statfs` magic: ext4 0xef53, btrfs 0x9123683e, xfs 0x58465342, 9p
  0x01021997, CIFS 0xff534d42, SMB2 0xfe534d42, NFS 0x6969, FUSE 0x65735546
  (https://man7.org/linux/man-pages/man2/statfs.2.html).
- F15 GitHub runners: `macos-15`, `macos-26`, `xcode-27`, `windows-2025`,
  `windows-11-arm`; Windows runs "as administrators with User Account
  Control (UAC) disabled"; free on public repositories
  (https://docs.github.com/en/actions/reference/runners/github-hosted-runners).
  `xcode-27` "previously ran on macOS 26" and now runs macOS 27, arm64
  only (https://github.blog/changelog/2026-09-10-xcode-27-runner-image-now-runs-on-macos-27/).
- F16 Anchored form `/.resolve/<n>/.vol/<dev>/<rootIno>/<rel>`: symlinks
  refused (vout:10-11); two-link files and four fork spellings refused with
  flag 101 (vout:12-16); `..` leaves the root under 101 (vout:17) and is
  refused under 103, which also opens a plain file (vout:32-34); `mkdir`,
  `rmdir`, `link` (no-replace), `rename`, `unlink`, `readdir`, `lstat` and
  `O_CREAT|O_EXCL` work under 69 and 71 (vout:18-24, 35-36). With another
  tree moved to the root path between calls, plain M5 serves its bytes and
  passes both checks (vout:5-6); the anchored form still reads the vault
  and the root check fails (vout:25-27); after the root moves, the anchor
  follows it (vout:28-29). A 1040-byte absolute path fails plain and in
  `realpath.native` (`ENAMETOOLONG`); its 1001-byte anchored form opens
  (vout:39-43).
- F17 Firmlinks: `SF_FIRMLINK` 0x00800000 lies in `SF_SETTABLE` 0x3fff0000,
  the "superuser changeable flags" (SDK `sys/stat.h` 336, 351), so the
  server's user cannot create one inside a vault. The system's own
  firmlinks join the system and Data volumes; `F_GETPATH` returns the
  firmlinked path of an fd and `F_GETPATH_NOFIRMLINK` the other (local
  `man 2 fcntl`). A path sample is not an identity: it reports the fd's
  name at the time of the call.
- F18 Directories have nlink above 1 on APFS (a folder with two
  subfolders: 4, local `stat`), so a single-link rule applies to regular
  files only.
- F19 GitHub-hosted runners: "While nested virtualization is technically
  possible while using runners, it is not officially supported"
  (https://docs.github.com/en/actions/concepts/runners/github-hosted-runners).

## Options considered

macOS options are M0 to M5, Windows options W0 to W3. On macOS, pure Node (M1, M4, M5) shares three limits no flag removes: no
descriptor-relative mutation, so every commit is a path walked again (F6,
F7); no `renameatx_np`, so a no-replace move is two steps (F4, F9); and
no way to see whether `fsync` reached stable storage (F2).

### M0. Stay Linux-only on macOS until M2 ships (recommended)

Nothing served, nothing at risk. Value lost: no macOS host; the owner cannot
run the product end to end on the macOS machine he develops on until M2
passes its acceptance suite.

### M2. Native addon: descriptor-relative calls (planned native path)

Planned, not accepted: building it needs a revision of this ADR that
defines trusted root acquisition, binds policy facts to that root or fails
closed, and makes G1-G5 release gates (Decision).


- N-API addon, the build W2 shares. Root opened once and held; each
  segment `openat(parent, seg, O_NOFOLLOW|O_RESOLVE_BENEATH)` from the held
  parent, one component per call, as on Linux (`fd.ts:66-75`); `..` and
  `..`-prefixed segments refused before lookup (F8); on the opened fd,
  `fstat` type, nlink 1 for regular files (F18) and `st_dev` equal to the
  root's before any use (G1, G5); read-back by `F_GETPATH` against the
  root (G2), a path sample (F17).
- Exact spelling: every segment, write leaves and move or delete sources
  included, must equal its on-disk name as `F_GETPATH` returns it, before
  policy runs; an on-disk name that is not NFC is refused and listed as
  skipped (F9). Policy facts, `git check-attr` included, are computed from
  that spelling; git runs by path, so a re-check of the root around it can
  miss a substitution that is undone in between (F17). The revision binds
  git's input to the held root or fails closed.
- Commits on held folder fds: `openat(O_CREAT|O_EXCL)` temporary file,
  `fcntl(F_FULLFSYNC)` on it before publication, a failure refusing the
  write (no silent fallback, F2); `linkat` for create,
  `renameatx_np(RENAME_EXCL|RENAME_NOFOLLOW_ANY)` for moves and trash,
  `renameat` for update (F4); then `F_FULLFSYNC` on every affected
  folder, a failure reported as committed with durability unconfirmed,
  never as a refusal. Expected to hold G1-G5 with only ADR-002's races (an
  in-vault folder moved after G4 takes the write with it; an update can
  overwrite a change made after the revision check) (inferred until the
  release gates pass).
- Same addon can carry Linux `openat2` (plan backlog: resolver hardening). Floor macOS 15.4
  (`O_RESOLVE_BENEATH`, F5); acceptance on `macos-15`, `macos-26` and
  `xcode-27` (F15), with roots on each side of the system/Data firmlink
  boundary (F17); `F_FULLFSYNC` on an APFS folder fd is an unverified
  release gate.
- Costs: per-platform builds, prebuilt binaries, arm64 signing (inferred),
  memory-safety review; about 600 lines (inferred).

| Risk (M2) | I | Inh. P | Inh. | Mitigation | Res. P | Res. |
| --- | --- | --- | --- | --- | --- | --- |
| Memory-safety bug in the addon | 5 | 2 | 10 | small surface, ASan, fuzzing, cross-family review | 1 | 5 |
| Symlink, fork or two-link file served | 4 | 3 | 12 | one-component `O_NOFOLLOW` opens, `..` refusal, nlink on the fd | 1 | 4 |
| Case or Unicode alias reaches a file under an unchecked spelling | 4 | 3 | 12 | `F_GETPATH` spelling on every segment and leaf | 1 | 4 |
| Racer moves an ancestor out between open and read | 4 | 2 | 8 | `F_GETPATH` read-back | 1 | 4 |
| Commit lands elsewhere after G4 | 4 | 2 | 8 | descriptor-relative commit (ADR-002 residual) | 1 | 4 |
| A mount reached during traversal or commit | 4 | 2 | 8 | `st_dev` per opened fd before use; commits on held fds | 1 | 4 |
| Policy facts read from another tree | 4 | 2 | 8 | git input bound to the held root, else fail closed | 1 | 4 |
| Network, FUSE or non-APFS root | 4 | 2 | 8 | `fstatfs` type on the held root | 1 | 4 |
| Durability lost without `F_FULLFSYNC` | 3 | 2 | 6 | staged file flushed before publication; folder flush failure reported | 1 | 3 |
| Binary missing for a host | 3 | 3 | 9 | prebuilt per target; refuse start | 1 | 3 |

Highest 12 inherent, 5 residual. Impact-4+ chance: 20-70% inherent
(independent: 53%), 0.5-4% residual (4%).

### M5. No-follow prefix over a volfs root anchor

- Every call names `/.resolve/<n>/.vol/<dev>/<rootIno>/<rel>` (F16): file
  opens `n` = 103 with `O_NOFOLLOW_ANY|O_NONBLOCK`; folder opens, `link`,
  `rename`, `unlink`, `mkdir`, `rmdir`, `readdir`, `lstat` `n` = 71. Exact
  spelling by `realpath.native(abs) === abs`, a separate lookup (F9).
  Folder moves `mkdir` the target, then `rename` onto it; file moves
  `link`, then `unlink`. Floor 26.0; a self-test in the vault refuses
  start on any other result. About 350 lines (inferred), no dependency.
- G1 holds (vout:10-17, 32-33). G2 for reads is detection: the open is a
  path walk from `/` (F7), then `fstat` against an anchored `lstat` and the
  root check, each a further walk; foreign bytes need a racer to win the
  window of more than one syscall (F7: not observed on 27.3).
- Writes lose parity. G4: the commit is walked again from `/`, so a tree
  substituted at the root path, or any ancestor of it, inside the commit's
  own syscall receives the write (F7); on Linux the commit stays in the
  held folder. G3: a folder move publishes an empty placeholder that
  `rename` replaces even if a racer swapped in its own empty folder (F9);
  a file move shows two names and its `unlink` removes whatever holds the
  source name by then. G5: `st_dev` is checked on held folders at G4, but
  a mount placed over a folder in the vault afterwards takes the commit
  (F6: `LOCAL` admits local images). Durability rests on libuv's silent
  fallback (F2).
- Rejected variants: plain M5 (`<root>/<rel>`), where a tree substituted
  between calls is served and passes every check (vout:5-6); M5 for reads
  only, about 200 lines on two private interfaces that M2 replaces: its
  open and each check are path walks through the volfs window (F7), so
  reads are detection, not Linux's descriptor-relative opens.

| Risk (M5) | I | Inh. P | Inh. | Mitigation | Res. P | Res. |
| --- | --- | --- | --- | --- | --- | --- |
| Named fork read under a path policy never sees (F8) | 4 | 3 | 12 | `..` refusal, `NOXATTRS` (vout:13-16, 32); views already refuse (F8) | 1 | 4 |
| A symlink in the vault is followed out | 4 | 3 | 12 | `NOFOLLOW_ANY` on every syscall; self-test | 1 | 4 |
| Case or Unicode alias, write leaves included | 4 | 3 | 12 | `realpath.native` equality on every leaf | 1 | 4 |
| Racer moves an ancestor out between open and read | 4 | 2 | 8 | anchored read-back | 1 | 4 |
| Tree substituted at the root path is served (F16) | 4 | 2 | 8 | root-inode anchor; read-back; root check | 1 | 4 |
| Commit lands outside the root through a substitution inside its syscall (F7) | 4 | 2 | 8 | none: no check follows a commit | 2 | 8 |
| Commit crosses a mount placed after G4 | 4 | 2 | 8 | none: `st_dev` checked only at G4 | 2 | 8 |
| Commit lands in another in-vault folder after G4 | 4 | 2 | 8 | G4 per commit | 1 | 4 |
| Policy facts read from another tree | 4 | 2 | 8 | root check around git | 1 | 4 |
| Network, FUSE or non-APFS root | 4 | 2 | 8 | `LOCAL`; `statfs` type equals `/` (vout:47-61) | 1 | 4 |
| Private prefix or volfs changes meaning and stops refusing | 4 | 2 | 8 | self-test in the vault at every start | 1 | 4 |
| Moved root keeps serving (anchor follows it, vout:28) | 3 | 2 | 6 | root dev/ino per request and commit | 1 | 3 |
| Private prefix or volfs removed: macOS service lost (F7) | 3 | 2 | 6 | self-test fails closed | 2 | 6 |
| Durability weaker without `F_FULLFSYNC` (F2) | 3 | 2 | 6 | root type equals `/`; fallback stays invisible | 2 | 6 |
| File move unlinks a file raced in at the source name | 3 | 2 | 6 | source inode re-checked before `unlink` | 1 | 3 |
| Folder move replaces a raced-in empty folder (F9) | 2 | 2 | 4 | `mkdir` claim | 1 | 2 |
| Move or create leaves two names or a placeholder (crash, sync mid-move) | 2 | 3 | 6 | nlink check refuses serving; start-up sweep | 2 | 4 |
| Notes with an absolute path over 1024 bytes unservable (F16) | 2 | 2 | 4 | clean refusal; `ENAMETOOLONG` test | 2 | 4 |
| FIFO or device stalls a read (F9) | 2 | 2 | 4 | `O_NONBLOCK`, `fstat` type | 1 | 2 |

Highest 12 inherent, 8 residual. Impact-4+ chance: 20-100% inherent
(independent: 66%), 5-15% residual (14%); plain M5 adds substitution
between calls, 4×2=8: 5-19% (18%).

### M4. Per-folder volfs anchors

- Each segment opened as `/.resolve/71/.vol/<dev>/<parentIno>/<seg>`
  (files 103); mutations named through held folders. Each name is still a
  path rewrite (F7), so a held folder's own path can be substituted inside
  a syscall and a moved parent is followed. Floor, interfaces and
  self-test as M5; about 400 lines (inferred).
- Risk rows as M5, plus a reused inode naming another held folder, 4×1=4
  both (APFS reuse unverified). Highest 12 inherent, 8 residual; chance
  20-100% inherent (66%), 5-15% residual (14%). More code than M5 for no
  closed row.

### M1. `chdir(root)` and relative opens with `O_RESOLVE_BENEATH`

- `chdir` holds the root vnode, so relative opens never reached a tree
  swapped in at the root path (0 of 1.4 million, rout:18), a real
  advantage over M5 for reads. Mutations cannot use it: Node's `link`,
  `rename`, `unlink`, `mkdir` and `opendir` take no no-follow flag, and the
  prefix that supplies one works only on absolute paths (F6), so writes and
  listings name `<root>/<rel>` as plain M5 does (vout:5-6).
- Variant: before each single-folder commit, `chdir` to the suffix-free
  `/.vol/<dev>/<folderIno>`, which the kernel binds to that inode (F7),
  then use one-component names. That binds create and update; cross-folder
  moves, no-replace moves and durability stay as M5 (writes inferred).
- Costs: `chdir` runs only on the main thread (F11); Workers still run
  and share the process cwd, so a cwd set once at start serves them, but
  the per-commit variant changes the cwd under any concurrent Worker or
  libuv request and serializes commits on the main thread. One process
  per vault (one root per config, `config.ts:396-401`); every other
  relative path in the process asserted absolute (`config.ts:114`).
- Risk rows as M5, the commit substitution row widened from one syscall to
  between calls, plus "a dependency changes the cwd" 4×2=8 → 4×1=4.
  Highest 12 inherent, 8 residual; chance 20-100% inherent (68%), 5-15%
  residual (14%).

### M3. `@openclaw/fs-safe` 0.29.0

Rust addon; calls its own macOS mode "best-effort" (security model line
316). Fails the maturity screen (0.x, 42 releases in 90 days). Rejected;
useful as a reference.

### W0. Stay Linux-only; WSL 2 is the supported Windows setup (interim, with M0)

- Deployment profile: the vault in the distro's own ext4, the server
  inside WSL with Linux code unchanged (`/proc/self/fd`, `mnt_id`, GNU
  `mv`). Under WSL only, roots are refused unless `statfs` type is ext4,
  btrfs or xfs (F14), so a `/mnt/c` vault (9p) fails closed; applying the
  allowlist to native Linux is a separate owner decision. Windows Obsidian
  over `\\wsl.localhost` writes as the distro's default user (F14), a
  concurrent writer under ADR-002's residuals.
- Acceptance: start with writes enabled inside WSL, so the GNU `mv` probe
  (`writer.ts:595-611`) and the attack suite run there; a native Windows
  job proves only the clean refusal. Nested virtualization, which WSL 2
  needs, is unsupported on GitHub-hosted runners (F19), so a recorded WSL
  run under `docs/records/verification/` is the release evidence and
  gates the W0 release.
- Cost: documentation, the allowlist, one WSL check. Value lost: no native
  Windows service; Windows-side vaults and cloud placeholders unserved.

| Risk (W0) | I | Inh. P | Inh. | Mitigation | Res. P | Res. |
| --- | --- | --- | --- | --- | --- | --- |
| `/mnt/c` vault served with untested semantics | 4 | 3 | 12 | fs-type allowlist under WSL | 1 | 4 |
| Windows apps writing through `\\wsl.localhost` race the server | 3 | 3 | 9 | ADR-002 revision check; documented | 2 | 6 |
| Obsidian over `\\wsl.localhost` is slow or fails | 2 | 3 | 6 | documented | 3 | 6 |

Highest 12 inherent, 6 residual. Impact-4+ chance: 20% inherent, 0.5%
residual (one row, so no range).

### W1. Pure Node: per-segment `lstat` checks

`lstat` each segment, open the full path, compare `fstat` identity with a
second walk. G1 is detected, never prevented (F12).

| Risk (W1) | I | Inh. P | Inh. | Mitigation | Res. P | Res. |
| --- | --- | --- | --- | --- | --- | --- |
| Junction swapped in during a request is followed out | 4 | 4 | 16 | two `lstat` walks, identity compare | 2 | 8 |
| Exclusive create follows a dangling symlink (F12) | 4 | 2 | 8 | `lstat` leaf first (racy) | 2 | 8 |
| ADS, 8.3 alias or reserved name reaches unchecked bytes | 4 | 3 | 12 | refusal (Breaks 5), exact name | 1 | 4 |
| A move replaces a file (`MOVEFILE_REPLACE_EXISTING`) | 3 | 3 | 9 | existence check | 2 | 6 |

### W1b. Pure Node with `UV_FS_O_EXLOCK` pins

Open the root and each ancestor with bit 0x10000000 (share mode 0, F12) and
compare each handle's identity with `lstat`'s. The pinning open follows a
junction before the compare (F12), the create leaf stays unpinned, and
Node's `st_ino` is narrower than `FileIdInfo`: detection, not prevention.
The pin also fails while any process holds a folder open (Obsidian's
watcher, Explorer, indexer, antivirus). Rejected as a write candidate.

| Risk (W1b) | I | Inh. P | Inh. | Mitigation | Res. P | Res. |
| --- | --- | --- | --- | --- | --- | --- |
| Junction swapped in during a request | 4 | 4 | 16 | pins stop ancestor moves; identity compare after the follow | 2 | 8 |
| Exclusive create follows a dangling symlink at the leaf | 4 | 2 | 8 | `lstat` leaf first (racy) | 2 | 8 |
| Pin fails while Obsidian watches the root: no service | 3 | 4 | 12 | bounded retry, then refuse | 4 | 12 |
| ADS, 8.3 alias or reserved name | 4 | 3 | 12 | refusal, exact name | 1 | 4 |

### W2. Native helper: handle-relative opens (planned native path after W0)

Planned, not accepted, on the same terms as M2: the revision defines how
the root itself is opened without following a reparse point, since every
handle-relative open starts from it (F13).


- N-API addon (M2's build). Local NTFS only. Root and every ancestor held
  without `FILE_SHARE_DELETE`. Each segment: `NtCreateFile`,
  `RootDirectory` = held parent, one-component name, `:` and the other
  Breaks 5 names refused before lookup, `FILE_OPEN_REPARSE_POINT`, no
  `OBJ_CASE_INSENSITIVE`; any reparse tag refuses (placeholders, dedup and
  WOF included, never reopened); `FILE_COMPLETE_IF_OPLOCKED`, with
  `STATUS_OPLOCK_BREAK_IN_PROGRESS` treated as success whose handle is
  closed on refusal (F13). The directory-open flag set is outside the
  documented `FILE_DIRECTORY_FILE` list (F13): a `windows-2025` probe
  confirms it before W2 is built.
- On the handle: `FileStandardInfo.NumberOfLinks` = 1 for regular files,
  `FileIdInfo`
  identity and volume (not libuv `st_dev`, F12), spelling equal to the
  normalized `GetFinalPathNameByHandleW` name or the parent's directory
  entry, ordinal compare.
- Publication: temporary file by `FILE_CREATE` in the held target folder;
  `FileRenameInfoEx` on the retained source handle with `RootDirectory` =
  held destination folder, a single-component name, and `Flags` without
  `FILE_RENAME_REPLACE_IF_EXISTS` for create, moves and trash; update sets
  it and first copies the target's DACL to the temporary file, refusing a
  target with alternate streams (F13). The staged file is flushed
  (`FlushFileBuffers`) before the rename, a failure refusing; the affected
  folders after it, a failure reported as committed with durability
  unconfirmed. Rename atomicity and crash durability are separate
  acceptance items, NTFS folder flushing an unverified release gate;
  sharing conflicts are tested.
- Expected to hold G1-G5 (inferred until the release gates pass). About 800 lines of C++ (inferred), x64 and arm64, owner and
  ACL checks (Breaks 8). Value lost at launch: cloud placeholder vaults
  (OneDrive Files On-Demand), ReFS and network roots.

| Risk (W2) | I | Inh. P | Inh. | Mitigation | Res. P | Res. |
| --- | --- | --- | --- | --- | --- | --- |
| Memory-safety bug in the helper | 5 | 2 | 10 | small surface, ASan, fuzzing, cross-family review | 1 | 5 |
| Any reparse point processed or followed | 4 | 3 | 12 | `FILE_OPEN_REPARSE_POINT`; every tag refused | 1 | 4 |
| ADS, 8.3, reserved name, case or per-folder case sensitivity | 4 | 3 | 12 | refusal before lookup; spelling from the handle; `fold` property test | 1 | 4 |
| FileId collision (64-bit truncation on ReFS) | 4 | 2 | 8 | `FileIdInfo`; NTFS only | 1 | 4 |
| Update replaces the target's DACL | 4 | 2 | 8 | DACL copied first; streams refuse | 1 | 4 |
| Cloud placeholder vault refused | 2 | 4 | 8 | documented: keep the vault outside OneDrive | 3 | 6 |
| Rename not durable after a crash | 3 | 2 | 6 | staged file flushed first; folder flush failure reported; crash test | 1 | 3 |
| Oplock break mishandled or stalls the threadpool | 3 | 2 | 6 | alternate success handled; handle closed | 1 | 3 |
| Binary missing for a host | 3 | 3 | 9 | prebuilt per target; refuse start | 1 | 3 |
| Directory flag set rejected | 2 | 3 | 6 | `windows-2025` probe first; refuse start | 1 | 2 |
| Pins make Obsidian's rename fail during a request | 2 | 3 | 6 | hold only for the request | 2 | 4 |
| Antivirus or an open target causes sharing violations | 2 | 3 | 6 | bounded retry, then refuse | 2 | 4 |

Highest 12 inherent, 6 residual. Impact-4+ chance: 20-55% inherent
(independent: 45%), 0.5-2.5% residual (2.5%).

### W3. FFI instead of an addon (`koffi` 3.5.0)

W2's calls from TypeScript. One maintainer, no provenance, an install
script to review; hand-written `OBJECT_ATTRIBUTES` layouts move
memory-safety risk out of the compiler's view. Not chosen.

## Decision

This ADR accepts M0 and W0 only.

- macOS: M0. No pure-Node option reaches parity: every commit is a path
  walked again from `/` (F6, F7), moves are two steps (F9), and durability
  failures are invisible (F2). Their residual highest is 8 and their
  impact-4+ residual 5-15%, against 0.5% for M0 and W0 together; the
  reads-only M5 variant is detection on private interfaces that M2
  replaces. M3 fails the screen.
- Windows: W0, released once the recorded WSL run passes (F19). W1 and W1b
  only detect a junction (F12).
- Planned native paths, M2 and W2 (narrowed to local NTFS with every
  reparse tag refused): their residual range, 0.5-4% and 0.5-2.5%, sits
  below every pure-Node option's 5-15%, but nothing is built until a
  revision of this ADR is accepted that defines trusted root acquisition
  on both platforms, binds policy facts to that root or fails closed,
  makes G1-G5 release gates, applies the single-link rule to regular
  files only (F18), and adds the system/Data firmlink test (F17).
- Components accepted: `src/fs/root-type.ts` (WSL root allowlist).
  Planned: `native/` (one addon, macOS and Windows),
  `src/resolver/darwin.ts` and `src/write/darwin.ts` on it,
  `src/fs/platform.ts` (picks one).

## Order of work

1. Platform-neutral fail-closed fixes, Linux included: `..`-prefixed and
   Windows-reserved segments (Breaks 5), flag assertion (Breaks 2), attack
   test for the fork path.
2. W0: WSL root allowlist, documentation, the recorded WSL run with writes
   enabled; `windows-2025` and `macos-26` prove the clean refusal.

   Steps 3-7 wait for the revision of this ADR (Decision).
3. Addon skeleton: build, sign, load by path; dependency screen passed
   for `node-addon-api` and `node-gyp`; ASan and fuzzing in CI.
4. M2 resolver on `macos-15`, `macos-26`, `xcode-27`: list, search, read
   end to end, with the attack suite and an NFD fixture.
5. M2 writer; the `strace` case (`writer.attack.test.ts:254`) becomes a
   never-replace test on each platform.
6. `windows-2025` probe of W2's directory flag set, then W2 resolver and
   writer; attacker steps as a created standard user.
7. Linux `openat2` in the same addon.

## What else breaks off Linux

| # | Where | Problem | Fix |
| --- | --- | --- | --- |
| 1 | `src/resolver/fd.ts:31-33`, `fd.ts:53`, `resolver.ts:143`, `writer.ts:409`, `writer.ts:415`, `writer.ts:445` | `/proc/self/fd` paths and read-back | per-platform implementation |
| 2 | `src/resolver/fd.ts:4-6` | On Windows `O_NOFOLLOW`, `O_DIRECTORY`, `O_NONBLOCK`, `O_NOCTTY` are undefined (F1); `x \| undefined` is `x`, so no-follow drops silently; reused by `src/policy/facts.ts:300-301`, `src/audit/file-audit.ts:30-37` | assert every flag is a number at load |
| 3 | `src/resolver/fd.ts:96-101`, `writer.ts:614-619` | `mnt_id` from `/proc/self/fdinfo`; umask from `/proc/self/status` | `st_dev` on the fd (M2), `FileIdInfo` volume (W2); `process.umask()` once at start |
| 4 | `src/write/writer.ts:99`, `writer.ts:574`, `writer.ts:596-611` | GNU `mv` on `/proc/self/fd/3`; macOS `/bin/mv` is BSD, so writes refuse start | M2 `renameatx_np`; W2 `FileRenameInfoEx` |
| 5 | `src/resolver/fd.ts:10`, `fd.ts:13-21` | Accepts `..namedfork` (F8), `:` (ADS), trailing dot or space, `NUL.md`, 8.3 aliases (F13); the Windows ones are parity issues with Explorer and Obsidian under W2, not escapes | refuse on every platform |
| 6 | `src/resolver/fd.ts:19`, `src/view/grants.ts:107-113`, `src/view/fold.ts:6-7`, ADR-003 line 186, `src/policy/facts.ts` `#checkAttr` | APFS and NTFS are case-insensitive; APFS matches NFC to NFD and keeps NFD names (F9); policy and `git check-attr` see the requested spelling | exact on-disk name on every segment and leaf before policy (M2, W2); non-NFC on-disk names refused; `fold` property test including per-folder case sensitivity |
| 7 | `src/policy/facts.ts:567-575`, `facts.ts:262-280` | git env `GIT_CONFIG_GLOBAL=/dev/null`, `PATH` `/usr/bin:/bin`, drops Windows `SystemRoot` and `Path` (inferred to break git); `gitCryptMention` walks with `readdir`/`join`; git runs in the root path (`facts.ts:568`) | `os.devNull`; pass `SystemRoot`/`Path`; walk through the resolver; root identity re-checked around git |
| 8 | `src/fs/owner.ts:8`, `owner.ts:11`; callers `src/config/accepted.ts:55`, `accepted.ts:100`, `src/audit/file-audit.ts:179` | `process.getuid` absent on Windows (F11); mode bits synthesized (F1); fails closed | owner SID and DACL check in the W2 addon |
| 9 | `src/cli.ts:302-311` | `SIGTERM` never raised on Windows (F11); a torn audit tail blocks start (`file-audit.ts:45`, `file-audit.ts:166`) | console-close and service-stop handlers; explicit torn-tail repair |
| 10 | `src/audit/file-audit.ts:10`, `file-audit.ts:30-37` | Windows drops `O_NOFOLLOW`, `O_NONBLOCK`, mode 0600; exclusive create follows a dangling symlink (F12) | Breaks 2; open through the W2 addon; ACL check |
| 11 | `src/http/listen.ts:56-64`, `src/config/config.ts:242-243` | Unix socket created at its mode under a umask, its group checked against `http.socketGroup`; Windows `listen(path)` is a named pipe | loopback TCP or a pipe with an ACL; refuse `socketMode` and `socketGroup` |
| 12 | `src/resolver/resolver.ts:98`, `writer.ts:408`, `config.ts:114`, `config.ts:442` | `${root}/${rel}` comparisons; `\`, drive letters, `\\?\`; network roots on every platform (SMB follows server-side links unseen) | one platform path function; WSL fs-type allowlist; `fstatfs` type on the held root (M2); local NTFS check (W2) |
| 13 | `src/config/accepted.ts:73`, `accepted.ts:77` | `mkdir` 0700 and `open` 0600 ignored on Windows; exclusive create as row 10 | ACL check; W2 create |
| 14 | `src/resolver/resolver.test.ts:9-17`, `src/write/writer.attack.test.ts:30-50`, `.github/workflows/ci.yml:17` | suites skip off Linux; CI is Ubuntu only | port suites; CI matrix (Order of work 2, 4, 6) |

`writer.ts:331` already strips `:` from trash names.

## Dependency screen (registry, 2026-12-17)

| Package | Version | License | Published | Provenance | Install script | Verdict |
| --- | --- | --- | --- | --- | --- | --- |
| `node-addon-api` (dev, header-only) | 8.9.2 | MIT | 2026-08-12 | yes | none | passes pending code read (M2, W2) |
| `node-gyp` (build tool) | 13.2.0 | MIT | 2026-12-09 | yes | none | 10 dependencies to screen; CI only |
| `koffi` | 3.5.0 | MIT | 2026-12-09 | no | yes | install script review; one maintainer |
| `@openclaw/fs-safe` | 0.29.0 | MIT | 2026-12-05 | yes | none | fails maturity (0.x) |

M0 and W0 need no dependency. Load a prebuilt `.node` by path; no loader
package.

## Overall risk

Accepted now (M0, W0): highest 12 inherent, 6 residual (W0's
`\\wsl.localhost` rows). Impact-4+ chance per year: 20% inherent, 0.5%
residual (one row). With M2 and W2 later: highest 12 inherent, 6 residual
(placeholder refusal); 20-100% inherent (independent: 79%), 0.5-7%
residual (7%). Value lost by
M0 until M2 ships: no macOS host, no end-to-end run on the owner's
development machine; by W0: no native Windows service.

## Consequences

- Easier: one native addon serves macOS, Windows and later Linux
  `openat2`, with the same descriptor-relative model as ADR-001/002; no
  private macOS interface.
- Harder: a native build, signing and memory-safety review before any
  macOS or native Windows service; three implementations behind one
  interface.
- Locked in: exact on-disk names as the only names policy sees, non-NFC
  names refused; W2 refuses every reparse tag at launch.
- Open (unverified): whether 27.x removed the volfs window (F7; matters
  only if a pure-Node option returns); W2's directory flag set; NTFS
  rename atomicity and folder flush; `F_FULLFSYNC` on an APFS folder fd;
  Node's Windows dangling-symlink create (F12); `koffi` under
  `--ignore-scripts`.
