# ADR-004 — Serving on macOS and Windows

**Status:** proposed (research draft, 2026-12-17; not reviewed)

## Context

Plan item 2: the server runs on macOS, Linux and Windows. Today
`LinuxResolver.create` and `LinuxWriter.create` refuse any other platform
(`src/resolver/resolver.ts:68`, `src/write/writer.ts:169`), because every
open, check and commit is anchored on `/proc/self/fd` (ADR-001, ADR-002).
Guarantees any port must keep:

- G1 No symlink, junction or other reparse point is followed in any path
  component; a served file has exactly one link (`resolver.ts:141`).
- G2 No escape from the root by a swap during resolution: every segment is
  opened relative to its held parent (`fd.ts:66-75`) and the opened file's
  kernel path is read back against the root (`resolver.ts:143`).
- G3 Atomic writes: synced temporary file, then `link` (create, never
  replaces) or `rename` (update); moves and deletes never replace or copy
  (`writer.ts:191-270`, `writer.ts:566-592`).
- G4 Each held folder re-verified right before each commit
  (`writer.ts:405-411`).
- G5 Same mount: every opened folder on the root's mount (`fd.ts:96-101`,
  `writer.ts:400-402`).

Node 26 has no `openat`, `renameat2`, `linkat` or `fcntl` (F2). The
attacker is the MCP caller, who controls path strings only; a racing local
process with the server's user is the residual case ADR-001 and ADR-002
already accept (score 4).

## Facts

Checked 2026-12-17. "Local" means run on macOS 27.3 (Darwin, Node
v26.15.0); output in `evidence/macos-probe-output.txt`, scripts beside it.

- F1 Node `fs` open constants: "On Windows, only `O_APPEND`, `O_CREAT`,
  `O_EXCL`, `O_RDONLY`, `O_RDWR`, `O_TRUNC`, `O_WRONLY`, `UV_FS_O_FILEMAP`,
  … are available." `O_NOFOLLOW`: "the open should fail if the path is a
  symbolic link." File `mode`: "On Windows, only the write permission can be
  manipulated."
  https://github.com/nodejs/node/blob/v26.15.0/doc/api/fs.md (lines 8972,
  9034-9037, 4211-4213; rendered at https://nodejs.org/api/fs.html#file-open-constants)
- F2 Node passes open flags straight to `open(2)` on POSIX: libuv
  `r = open(req->path, req->flags, req->mode)`
  (https://github.com/libuv/libuv/blob/v1.52.1/src/unix/fs.c line 371; Node
  26.15.0 bundles libuv 1.52.1, `process.versions.uv`). So raw macOS flag
  bits work from JavaScript (local). `fsync` on macOS is `F_FULLFSYNC`
  (same file, line 182).
- F3 macOS `open(2)` (local `man 2 open`, Darwin 27.3): `O_NOFOLLOW_ANY` "do
  not follow symlinks in the entire path"; `O_RESOLVE_BENEATH` "path
  resolution must not escape the directory associated with the file
  descriptor", error `ENOTCAPABLE`; `O_UNIQUE` "fail if the file has more
  than one hard link". Values (SDK `sys/fcntl.h` 128, 129, 159):
  `0x1000`, `0x2000` ("same value as FDEFER"), `0x20000000`.
- F4 Same flags for mutations (local `man 2 rename`, `man 2 link`, `man 2
  unlink`; SDK `sys/stdio.h` 35-40, `sys/fcntl.h` 185-188):
  `renameatx_np` with `RENAME_EXCL` (EEXIST if the target exists, on volumes
  with `VOL_CAP_INT_RENAME_EXCL`), `RENAME_NOFOLLOW_ANY`,
  `RENAME_RESOLVE_BENEATH`; `linkat`/`unlinkat` with
  `AT_SYMLINK_NOFOLLOW_ANY`, `AT_RESOLVE_BENEATH`, `AT_UNIQUE`; `fcntl`
  `F_GETPATH` (50).
- F5 First xnu tag defining each, from
  `https://raw.githubusercontent.com/apple-oss-distributions/xnu/<tag>/bsd/sys/fcntl.h`
  and `.../bsd/sys/stdio.h`: `O_NOFOLLOW_ANY` by xnu-7195; `AT_SYMLINK_NOFOLLOW_ANY`
  and `RENAME_NOFOLLOW_ANY` xnu-8792; `O_RESOLVE_BENEATH` xnu-11417;
  `O_UNIQUE` and `RENAME_RESOLVE_BENEATH` xnu-12377. Tag-to-macOS mapping
  unverified (opensource.apple.com did not render); @openclaw/fs-safe's
  security model says `O_RESOLVE_BENEATH` is "macOS 15.4 and newer"
  (https://github.com/openclaw/fs-safe/blob/v0.29.0/docs/security-model.md
  line 310), consistent with xnu-11417; xnu-12377 is presumably macOS 26.
- F6 Local behavior: with `process.chdir(root)`, a relative `fs.openSync`
  with `O_RESOLVE_BENEATH|O_NOFOLLOW_ANY` opens files and folders inside;
  `a/../../outside/s.md` fails `ENOTCAPABLE` (-107); a symlink in a middle
  or the last component, absolute or relative target, fails `ELOOP`;
  `O_UNIQUE` on a two-link file fails `ENOTCAPABLE`; after the root folder
  is renamed elsewhere, relative opens still resolve beneath it (the cwd is
  a vnode, not a path). `O_RESOLVE_BENEATH` with an absolute path fails.
  `/dev/fd/N/child` is `ENOENT`, so macOS has no `/proc/self/fd` substitute.
  A FIFO opens with `O_NONBLOCK` (the `fstat` type check still refuses it).
- F7 `process.chdir`: "not available in Worker threads"; `process.getuid`:
  "not available on Windows"; "`'SIGTERM'` is not supported on Windows, it
  can be listened on."
  https://github.com/nodejs/node/blob/v26.15.0/doc/api/process.md (lines
  1017, 2526, 681)
- F8 Windows `net`: "the local domain is implemented using a named pipe.
  The path must refer to an entry in `\\?\pipe\` or `\\.\pipe\`."
  https://github.com/nodejs/node/blob/v26.15.0/doc/api/net.md lines 58-59
- F9 libuv on Windows: `fs.open` always shares
  `FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE` unless
  `UV_FS_O_EXLOCK`, sets `FILE_FLAG_BACKUP_SEMANTICS` and never
  `FILE_FLAG_OPEN_REPARSE_POINT`, so it follows reparse points; `rename` is
  `MoveFileExW(..., MOVEFILE_REPLACE_EXISTING)`; `fstat` takes `st_nlink`,
  `st_ino` (FileId) and `st_dev` (volume serial) from the handle, but a
  path `stat` that hits `ERROR_ACCESS_DENIED` falls back to a directory
  query that reports `NumberOfLinks = 1` ("No way to recover this info").
  https://github.com/libuv/libuv/blob/v1.52.1/src/win/fs.c lines 512, 610,
  1908, 1977, 2184; rename at v1.x line 2349.
- F10 `CreateFileW`: `FILE_FLAG_OPEN_REPARSE_POINT` opens the reparse point
  itself; it governs the opened name only, and the page says nothing about
  intermediate components (that they are followed is inferred). Without
  `FILE_SHARE_DELETE` "no process can open the file or device if it requests
  delete access … Delete access allows both delete and rename operations."
  Directories need `FILE_FLAG_BACKUP_SEMANTICS`.
  https://learn.microsoft.com/en-us/windows/win32/api/fileapi/nf-fileapi-createfilew
- F11 `NtCreateFile`: with `ObjectAttributes.RootDirectory` set, "the
  ObjectName member specifies a file name relative to this directory";
  `FILE_OPEN_REPARSE_POINT` bypasses reparse processing; `FILE_CREATE` fails
  if the name exists.
  https://learn.microsoft.com/en-us/windows/win32/api/winternl/nf-winternl-ntcreatefile
- F12 `FILE_RENAME_INFO`: `ReplaceIfExists` FALSE "and the target file exists
  then operation will return an error"; `RootDirectory` resolves a relative
  new name.
  https://learn.microsoft.com/en-us/windows/win32/api/winbase/ns-winbase-file_rename_info
- F13 `GetFinalPathNameByHandleW` returns the fully resolved path of a
  handle, `\\?\` form with `VOLUME_NAME_DOS`; on SMB, normalized queries
  walk each component.
  https://learn.microsoft.com/en-us/windows/win32/api/fileapi/nf-fileapi-getfinalpathnamebyhandlew
- F14 Windows naming: reserved `< > : " / \ | ? *`; `CON PRN AUX NUL
  COM1-9 COM¹²³ LPT1-9 LPT¹²³`, also "followed immediately by an
  extension; for example, NUL.txt"; "Do not end a file or directory name
  with a space or a period"; Windows "may also create a short 8.3 form …
  the 8.3 alias"; "Do not assume case sensitivity … NTFS supports POSIX
  semantics for case sensitivity but this is not the default."
  https://learn.microsoft.com/en-us/windows/win32/fileio/naming-a-file
- F15 WSL: "For the fastest performance speed, store your files in the WSL
  file system if you are working in a Linux command line … If you're
  working in a Windows command line …, store your files in the Windows file
  system"; Windows drives appear under `/mnt/c`.
  https://learn.microsoft.com/en-us/windows/wsl/filesystems
- F16 GitHub-hosted runners: macOS `macos-15`, `macos-26`, `macos-latest`
  (arm64), `macos-15-intel`, `macos-26-intel`; Windows `windows-2025`,
  `windows-latest`, `windows-11-arm`. "Windows virtual machines are
  configured to run as administrators with User Account Control (UAC)
  disabled." Standard runners are "free and unlimited on public
  repositories."
  https://docs.github.com/en/actions/reference/runners/github-hosted-runners

## Options considered

### macOS

#### M0. Stay Linux-only on macOS

- Holds G1-G5 trivially (nothing served). No cost, no dependency.
- Value lost: no macOS host, and no end-to-end run on the owner's macOS
  development machine.

#### M1. Pure Node: root as cwd, kernel-checked relative opens (recommended)

- `process.chdir(root)` once at start; every open is a root-relative path
  with `O_RESOLVE_BENEATH | O_NOFOLLOW_ANY` (folders add `O_DIRECTORY`,
  files `O_UNIQUE` where available, `O_NONBLOCK`). The kernel refuses any
  symlink in the path and any escape from the cwd vnode (F3, F6), the
  `openat2(RESOLVE_BENEATH | RESOLVE_NO_SYMLINKS)` that ADR-001 deferred
  (option C). The `fstat` checks stay (`resolver.ts:139-149`).
- G1 holds (kernel). G2 holds and is stronger than Linux today: containment
  is checked inside the lookup, so no read-back is needed. G4: open the held
  folder's path again with the same flags and compare `fstat` dev and ino.
  G5: `st_dev` equals the root's (macOS has no Linux-style bind mounts;
  whether nullfs mounts share `st_dev` is unverified). G3: temporary file via
  `open(O_CREAT|O_EXCL|O_RESOLVE_BENEATH|O_NOFOLLOW_ANY)`, `fsync` is
  `F_FULLFSYNC` (F2); publish with `fs.link` (fails if the name exists, F6)
  and `fs.rename`. No-replace file move: `link` then `unlink`. Folder move:
  `rename(2)` can only replace an empty folder, so the residual is losing
  an empty folder that appeared after the existence check.
- Weakens: `link`, `rename`, `unlink`, `mkdir` and `opendir` take paths
  without flags, so an ancestor swapped for a symlink between G4 and the
  commit redirects the write. On Linux, a held folder moved in that window
  already receives the write at its new place (ADR-002), so the class is
  the same: a local same-user racer inside one system call.
- Costs: one root per process; cwd is process-wide, so nothing else may
  call `chdir` (guard: wrap `process.chdir` to throw after start, and check
  `stat(".")` dev/ino against the pinned root fd per request); tests that
  create resolvers must run in forked processes (F7), not worker threads.
  Old kernels: unknown flag bits may be ignored, and `O_UNIQUE` reuses
  FDEFER's value (F3), so a start-up self-test in a temporary folder must
  see `ELOOP`, `ENOTCAPABLE` and the hard-link refusal, or refuse to start.
  It refuses below the xnu-11417 release (F5).
- Dependencies: none. About 300 changed lines (inferred): a
  `DarwinResolver` and a `DarwinWriter` behind today's interfaces, sharing
  `readChecked`.
- CI: `macos-15` and `macos-26` (F16) run the Linux attack suites ported to
  relative paths, plus the self-test; the `strace` case
  (`writer.attack.test.ts:254`) becomes a test that `RENAME_EXCL`-free
  moves never replace a file.

| Risk (M1) | Inherent | Mitigation | Residual |
| --- | --- | --- | --- |
| Flags ignored on an older kernel, so symlinks are followed | 5×3=15 | start-up self-test; `fstat` nlink and type checks kept | 5×1=5 |
| Write lands outside via an ancestor swapped after G4 | 4×2=8 | G4 per commit; temporary file opened beneath | 4×1=4 |
| cwd changed by a dependency, so the anchor moves | 4×2=8 | `chdir` guard; per-request cwd identity check | 4×1=4 |
| Case-insensitive APFS alias reaches a file under another spelling | 4×3=12 | exact-name check per segment (see Breaks, row 6) | 4×1=4 |
| `opendir` follows a swapped symlink and names outside entries | 3×2=6 | folder dev/ino checked before and after listing | 3×1=3 |

#### M2. Native addon: descriptor-relative calls

- An N-API addon exposes `openat` (with `O_RESOLVE_BENEATH|O_NOFOLLOW_ANY`),
  `fcntl(F_GETPATH)`, `renameatx_np(RENAME_EXCL|RENAME_NOFOLLOW_ANY|RENAME_RESOLVE_BENEATH)`,
  `linkat`, `unlinkat`, `mkdirat` on held folder fds (F4). The same addon
  can carry Linux `openat2`/`renameat2` (plan item 5).
- Holds G1-G5; commits are kernel-checked beneath the root, which closes
  ADR-002's residuals (on xnu-12377 or later for `RENAME_RESOLVE_BENEATH`).
- Costs: a C or C++ build per platform and arch, prebuilt binaries,
  signing on arm64 macOS (inferred), and memory-safety review. `node-addon-api`
  is header-only (a dev dependency); load the `.node` file by path so no
  runtime loader package is needed. About 600 lines of C++ plus TypeScript
  (inferred).

| Risk (M2) | Inherent | Mitigation | Residual |
| --- | --- | --- | --- |
| Memory-safety bug in the addon | 4×2=8 | small surface, ASan and fuzzing in CI, Codex review | 4×1=4 |
| Binary missing or mismatched for a host | 3×3=9 | prebuilt per target, refuse start when absent | 3×1=3 |
| Write race after G4 | 4×1=4 | kernel `RESOLVE_BENEATH` on the commit itself | 2×1=2 |

#### M3. `@openclaw/fs-safe` 0.29.0

- Root-handle library with a Rust addon; macOS uses `O_RESOLVE_BENEATH` and
  `F_GETPATH`, which its own model labels "best-effort"; no-replace moves
  with `renameatx_np(RENAME_EXCL)` (security model, lines 310-318).
- Fails the constitution's maturity screen: version 0.x, 42 releases in the
  last 90 days (registry, 2026-12-17). Its default admits in-root symlinks
  in some modes (line 134-136), so G1 needs per-call options; large surface
  (archives, stores; 4.2 MB unpacked). Rejected for now; worth reading as
  a reference implementation.

### Windows

#### W0. Stay Linux-only on Windows; WSL 2 is the supported path

- Holds G1-G5 unchanged when the vault lives in the WSL file system.
  Microsoft advises keeping files on the side of the tool that uses them
  (F15), and Obsidian runs on Windows, so either the server or Obsidian
  crosses file systems. A vault on `/mnt/c` is untested: whether `renameat2`
  with `RENAME_NOREPLACE` works there and how NTFS junctions appear are
  unverified, so `mv` may refuse every move (fails closed).
- Cost: documentation and one WSL end-to-end check. Value lost: no native
  Windows service.

#### W1. Pure Node: per-segment reparse checks

- `lstat` each segment, refuse reparse points, open the full path, then
  compare `fstat` FileId, volume serial and nlink against a second `lstat`
  walk.
- G1 is detected, never prevented: `fs.open` follows reparse points (F9) and
  Node has no `O_NOFOLLOW` on Windows (F1); a junction swapped in after the
  `lstat` walk and back before the check is served. Creating a junction needs
  no privilege (inferred). G2 and G4 are path-based check-then-use. No-replace
  folder moves are impossible (`MoveFileExW` replaces, F9); files via
  `link` then `unlink`. G5 by volume serial. Directory `fsync` on Windows
  is unverified.
- Dependencies: none.

| Risk (W1) | Inherent | Mitigation | Residual |
| --- | --- | --- | --- |
| A junction or symlink inside the vault is followed out | 4×4=16 | per-segment `lstat`, post-open identity check | 4×2=8 |
| Alternate data stream or 8.3 alias reaches unchecked bytes | 4×3=12 | reserved-name refusal, exact-name check | 4×1=4 |
| A move replaces an existing folder | 3×3=9 | existence check before rename | 3×2=6 |

#### W2. Native helper: handle-relative opens with pinned ancestors (recommended)

- N-API addon (same build as M2): each segment opened with `NtCreateFile`,
  `RootDirectory` = held parent handle, one-component name,
  `FILE_OPEN_REPARSE_POINT`, then refused if `FILE_ATTRIBUTE_REPARSE_POINT`
  (F11); folders opened with share mode excluding `FILE_SHARE_DELETE`, so no
  process can rename or delete a held ancestor until the request ends (F10).
  Read-back with `GetFinalPathNameByHandleW` (F13); volume serial and FileId
  for G5. Writes: temporary file by `FILE_CREATE` relative to the held
  folder, `FileLinkInfo` for create, `FileRenameInfo` with `RootDirectory`
  and `ReplaceIfExists` FALSE for moves and trash (F12), TRUE for update.
- G1 and G2 hold, G2 more strongly than Linux (ancestors cannot move).
  G3 holds if NTFS renames are atomic (inferred). G4 holds by the pin. G5
  holds. Reads go through the addon (Node cannot wrap a raw HANDLE; whether
  `_open_osfhandle` gives an fd Node accepts is unverified).
- Costs: about 800 lines of C++ (inferred), x64 and arm64 builds, Windows
  owner and ACL checks in the same addon (Breaks, row 8).

| Risk (W2) | Inherent | Mitigation | Residual |
| --- | --- | --- | --- |
| Memory-safety bug in the helper | 4×2=8 | small surface, ASan, fuzzing, Codex review | 4×1=4 |
| Pinned folders make Obsidian's rename fail during a request | 2×3=6 | hold handles only for the request, bounded | 2×2=4 |
| Antivirus or indexer causes transient sharing violations | 2×3=6 | bounded retry on sharing violation, then refuse | 2×2=4 |
| Reserved names, ADS, 8.3 aliases | 4×3=12 | reserved-name refusal, exact-name check | 4×1=4 |

#### W3. FFI instead of an addon (`koffi` 3.5.0)

- Same calls as W2 from TypeScript, no compiler. `koffi` 3.5.0: MIT,
  published 2026-12-09, one maintainer, no npm provenance, an install script
  (`node ./cnoke.cjs … --prebuild`) that must be reviewed and may not work
  under `--ignore-scripts` (unverified); about 6.5 million downloads a week.
  Hand-written struct layouts for `OBJECT_ATTRIBUTES` and
  `FILE_RENAME_INFO` move memory-safety risk into TypeScript, without
  compiler checks.

## Decision (draft)

- macOS: M1. It beats M0 by serving at all; beats M2 now because it reaches
  `RESOLVE_BENEATH`-strength reads with no dependency and no build (F6),
  while M2's extra (kernel-checked commits) only closes residuals Linux
  also carries; beats M3, which fails the maturity screen. M2 follows when
  the Linux `openat2` helper (plan item 5) lands, as one addon.
- Windows: W2, with W0 documented as the supported Windows setup until W2
  ships. W1 cannot keep G1 (F1, F9); W3 trades the compiler's checks for
  an unscreened install script.
- New components, one job each: `src/resolver/darwin.ts` (opens vault files
  beneath the cwd root), `src/write/darwin.ts` (changes the vault beneath
  it), `native/` (descriptor-relative file calls for Windows, later macOS
  and Linux), `src/fs/platform.ts` (picks the implementation and runs the
  start-up self-test).

## Order of work

1. Fail-closed fixes that are platform-neutral (Breaks rows 2, 5, 6): no
   behavior change on Linux.
2. macOS walking skeleton: `DarwinResolver.openStatus` and `entries`, the
   self-test, read-only list, search and read end to end on `macos-26`;
   CI matrix `ubuntu-latest`, `macos-15`, `macos-26`, running `make test`
   (the full gate fails on macOS upstream, AGENTS.md section 11).
3. `DarwinWriter` with the attack suite.
4. Windows CI on `windows-2025`: start-up refuses cleanly (today's state,
   proved); then named-pipe or TCP listen, signals, owner ACL.
5. W2 addon: resolver first (read-only skeleton), then writer; junction
   attacks via `fs.symlink(target, path, 'junction')` (F1), symlinks too
   (runners are administrators, F16).
6. Fold Linux `openat2` and macOS M2 into the addon.

## What else breaks off Linux

| # | Where | Problem | Fix |
| --- | --- | --- | --- |
| 1 | `src/resolver/fd.ts:31-33`, `fd.ts:53`, `resolver.ts:143`, `writer.ts:409`, `writer.ts:415`, `writer.ts:445` | `/proc/self/fd` paths and read-back | per-platform implementation |
| 2 | `src/resolver/fd.ts:4-6` | On Windows `O_NOFOLLOW`, `O_DIRECTORY`, `O_NONBLOCK`, `O_NOCTTY` are undefined (F1) and `x | undefined` is `x`: flags silently drop no-follow; reused by `src/policy/facts.ts:300-301` and `src/audit/file-audit.ts:30-37` | assert every flag is a number at load, refuse start otherwise |
| 3 | `src/resolver/fd.ts:96-101`, `writer.ts:614-619` | `mnt_id` from `/proc/self/fdinfo`; umask from `/proc/self/status` | `st_dev` on macOS, volume serial on Windows; `process.umask()` read once at start |
| 4 | `src/write/writer.ts:99`, `writer.ts:574`, `writer.ts:596-611` | GNU `mv` 9.5+ on `/proc/self/fd/3`; macOS `/bin/mv` is BSD (findMv fails, writes refuse start) | M1 link/rename; W2 `FileRenameInfo` |
| 5 | `src/resolver/fd.ts:10` | Segment check lacks Windows reserved characters (`:` opens an alternate data stream), trailing dot or space, device names (`NUL.md`), 8.3 aliases (F14) | refuse these on every platform, so a vault behaves the same everywhere |
| 6 | `src/view/grants.ts:107-113`, `src/view/fold.ts:6-7`, ADR-003 line 186, `src/policy/facts.ts` `#checkAttr` | APFS (default) and NTFS are case-insensitive (F14): `private/x.md` opens `Private/x.md`, but policy and `git check-attr` see the requested spelling; APFS also matches NFC requests to NFD names. Folded limits cover case; exact allows and gitignore-style patterns may not | resolver requires each segment to equal its directory entry exactly (after NFC), so policy always sees the on-disk name; property test that `fold` equates every pair the file system equates |
| 7 | `src/policy/facts.ts:567-575`, `facts.ts:262-280` | git probe env: `GIT_CONFIG_GLOBAL=/dev/null`, `PATH` default `/usr/bin:/bin`, and a replaced env drops Windows `SystemRoot` and `Path` (inferred to break git); `gitCryptMention` walks with `readdir`/`join`, following junctions | `os.devNull`; pass `SystemRoot`/`Path` on Windows; walk through the resolver |
| 8 | `src/fs/owner.ts:8`, `owner.ts:11`; callers `src/config/accepted.ts:55`, `accepted.ts:100`, `src/audit/file-audit.ts:179` | `process.getuid` absent on Windows (F7), so every check throws; mode bits are synthesized (F1). Fails closed: no start | Windows: owner SID and DACL check in the W2 addon; macOS unchanged |
| 9 | `src/cli.ts:302-311` | `SIGTERM` never raised on Windows (F7); a service stop kills the process without closing the audit; a torn last line then blocks start (`file-audit.ts:45`, `file-audit.ts:166`) | Windows service control or console-close handler; repair or quarantine a torn tail explicitly |
| 10 | `src/audit/file-audit.ts:30-37`, `file-audit.ts:10` | Windows: `O_NOFOLLOW` and `O_NONBLOCK` dropped (row 2), mode 0600 ignored | row 2 assertion; ACL check (row 8) |
| 11 | `src/http/listen.ts:56-64`, `src/config/config.ts:242-243` | Unix socket with umask and `chmod`; on Windows `listen(path)` is a named pipe (F8), `chmod` meaningless | Windows: TCP on loopback or a pipe with an ACL; refuse `socketMode` there |
| 12 | `src/resolver/resolver.ts:98`, `writer.ts:408`, `src/config/config.ts:114`, `config.ts:442` | Kernel paths compared with `${root}/${rel}`; Windows paths use `\`, drive letters and `\\?\` (F13); UNC roots reach SMB | compare through one platform path function; refuse network roots |
| 13 | `src/config/accepted.ts:73`, `accepted.ts:77` | `mkdir` 0700 and `open` 0600 ignored on Windows | ACL check (row 8) |
| 14 | `src/resolver/resolver.test.ts:9-17`, `src/write/writer.attack.test.ts:30-50`, `.github/workflows/ci.yml:17` | Suites skip off Linux; CI runs Ubuntu only | port suites; CI matrix (Order of work, steps 2 and 4) |

`writer.ts:331` already strips `:` from trash names, so they are valid on
Windows.

## Dependency screen (candidates, registry 2026-12-17)

| Package | Version | License | Published | Provenance | Install script | Verdict |
| --- | --- | --- | --- | --- | --- | --- |
| `node-addon-api` (dev, header-only) | 8.9.2 | MIT | 2026-08-12 | yes | none | passes screen pending code read; ~151M downloads/week |
| `node-gyp` (build tool) | 13.2.0 | MIT | 2026-12-09 | yes | none | 10 dependencies to screen; pin in CI only |
| `koffi` | 3.5.0 | MIT | 2026-12-09 | no | yes | needs install-script review; one maintainer |
| `@openclaw/fs-safe` | 0.29.0 | MIT | 2026-12-05 | yes | none | fails maturity (0.x, 42 releases in 90 days) |

`node-gyp-build` (4.8.4, last release 2024-11-19) is not needed: load the
prebuilt `.node` by path.

## Overall risk

Recommended set (M1, W2): highest score 15 inherent, 5 residual (old
kernel ignoring flags). Chance of any impact-4+ event in a year: about 30%
inherent, about 5% residual (inferred). Value lost by avoiding it (M0 and
W0): no native macOS or Windows host, and the owner cannot run the product
end to end on his macOS development machine.

## Consequences

- Easier: running and testing on macOS; macOS reads gain kernel-checked
  containment before Linux does.
- Harder: three platform implementations behind one interface; a native
  build and prebuilt binaries for Windows; one vault root per process on
  macOS.
- Locked in: start-up self-test as the gate for kernel features; exact
  on-disk names as the only names policy sees.
- Open (unverified): tag-to-macOS mapping (F5); nullfs and `st_dev`; NTFS
  rename atomicity and directory flush; WSL `/mnt/c` behavior; whether
  `koffi` works with `--ignore-scripts`; whether list output can name an
  entry without opening it (`src/policy/vault.ts:79-82`), which decides
  the M1 `opendir` risk.
