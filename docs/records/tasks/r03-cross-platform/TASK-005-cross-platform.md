---
status: closed
release: r03-cross-platform
number: 005
size: M
prd: PRD-001.R1, R2, R9, R19, R45, R47
---

# TASK-005 — Cross-platform interim: macOS refused, Windows through WSL 2

## Spec

Implement what ADR-004 accepts now (Decision; Order of work 2): M0, macOS
stays unsupported until the native addon, and W0, Windows through WSL 2,
released once a recorded WSL 2 run passes. ADR-004 Order of work step 1
(platform-neutral fail-closed fixes) is TASK-006 and lands before S2.

Also close plan backlog item 1's case-insensitive mount gap, which is
backlog work beyond M0 and W0 and changes placement validation on native
Linux too: the outside-root checks compare realpath strings, and on a
case-insensitive mount realpath keeps the given case, so a differently
cased configuration, `--prev-config`, audit file, audit key or stateDir
inside the root passes (R19, R47).

What a user sees today, from code reading (`src/cli.ts` `start`):

- macOS: `serve` loads the configuration, opens the audit log, then fails
  in `LinuxResolver.create` with `serve: unsupported platform`; nothing
  names macOS or a supported setup. `dry-run`, `explain`, `audit` print the
  same.
- Native Windows: the owner check (`src/fs/owner.ts:8`, `process.getuid`
  absent) fails first, so a start reports a file "is not owned by the
  server's user": misleading. README says only "Linux".

Acceptance:

- AC-1: On macOS, `serve`, `dry-run`, `explain` and `audit` exit 1 before
  reading any file, with one line naming macOS as unsupported until the
  native addon and pointing to README "Platforms"; `diff`,
  `migrate-config` and `--version` behave as on Linux (M0).
- AC-2: On native Windows, the same four commands exit 1 before reading
  any file, with one line saying to run inside WSL 2 with the vault in the
  distro's own filesystem and pointing to README "Platforms"; `diff`,
  `migrate-config` and `--version` behave as on Linux (W0).
- AC-3: Under the supported WSL 2 profile (AC-4), a root whose `statfs`
  type is not the ext-family magic 0xef53 (ext2, ext3, ext4), btrfs
  (0x9123683e) or xfs (0x58465342) is refused: at `loadConfig` by path, as
  a `root:` configuration error naming the type found (R9), and at
  `LinuxResolver.create` and `LinuxWriter.create` on the held root
  descriptor, which is closed on refusal, so the check binds to the root
  served. A refusal at `loadConfig` leaves no audit file; a descriptor
  refusal comes after `serve` opened the audit log. Native Linux is
  unchanged (ADR-004 W0, F14).
- AC-4: Host facts come from `process.platform`, and only on `linux` from
  `os.release()` and two file probes. The host is WSL when `os.release()`
  contains `microsoft` (case-insensitive) or
  `/proc/sys/fs/binfmt_misc/WSLInterop` or `WSLInterop-late` exists. It
  is the supported WSL 2 profile when `os.release()` ends in
  `-microsoft-standard-WSL2` (the stock kernel); any other detected WSL
  (WSL 1, a custom kernel) makes the four vault commands exit 1 before
  reading any file, with one line saying the WSL version is unsupported
  or unknown and naming WSL 2 with its stock kernel.
- AC-5: The configuration file, `--prev-config`, `audit.file`,
  `audit.keyFile` and stateDir are refused when any existing ancestor of
  their kernel-resolved location has the root's device and inode (bigint
  stats), so a differently cased spelling, a symlinked root or a bind
  mount of the whole root is refused like the root's own spelling (R19,
  R47). Boundary: a startup placement check only. It misses an outside
  bind mount of a descendant folder or file, a hard-linked file reached
  through an outside name, and a change between check and use; the audit
  log and key refuse multiply linked files (`file-audit.ts:179`), the
  configuration and accepted-state reads do not.
- AC-6: A recorded WSL 2 run passes and is filed as
  `docs/records/verification/TASK-005-wsl2.md` (Plan, WSL 2 run); it gates
  the release (ADR-004 W0, F19; R45). Status: steps 1 to 3 passed on
  ef5b8ce (Ubuntu 26.04, stock kernel); step 4 (case-insensitive mount)
  cannot run on the stock kernel, built without `CONFIG_UNICODE`, where
  the root cannot be case-insensitive; AC-5 rests on S1's tests.
- AC-7: README "Platforms" states Linux supported, Windows through WSL 2
  with setup steps and the `\\wsl.localhost` caveats, the supported WSL 2
  profile (stock kernel) and the detection limit (a custom kernel with
  neither marker is treated as native Linux, without the allowlist),
  macOS unsupported until the native addon, and that a vault shared into
  a Linux VM or container from a macOS or Windows host is unsupported.
  It states that the filesystem check covers the root's own mount only:
  a filesystem mounted below the root is read by the reader and refused
  by the writer (`writer.ts:408-411`), and is unsupported. The platform
  badge and the "Requires" line match. The Cloudflare runbook covers
  running the server and `cloudflared` inside the distro with systemd.
- AC-8: The owner-applied `macos-26` and `windows-2025` CI jobs pass on
  the release branch; each runs the four vault commands (exit 1, the
  platform line, no audit file) and `diff`, `migrate-config` and
  `--version` (as on Linux). Passing both gates the release (ADR-004
  Order of work 2).

## Scope

Expected files:

- `src/fs/host.ts`, `src/fs/host.test.ts`: host facts,
  `{ platform, wsl: "none" | "wsl2" | "unknown" }`, from injectable
  `process.platform`, `os.release()` and a file-exists probe (AC-4).
- `src/fs/root-type.ts`, `src/fs/root-type.test.ts`: the WSL root
  allowlist, ADR-004's accepted component (AC-3).
- `src/cli.ts`, `src/cli.test.ts`: the platform and WSL refusals before
  dispatch (AC-1, AC-2, AC-4); `--prev-config` through the identity check
  (AC-5).
- `src/config/config.ts`, `src/config/config.test.ts`: identity-based
  outside-root check replacing `beneath` for every caller;
  `resolveExisting` revised; root type at load (AC-3, AC-5).
- `src/resolver/resolver.ts`, `src/resolver/resolver.test.ts`,
  `src/write/writer.ts`, `src/write/writer.test.ts`: root type on the held
  descriptor through `root-type.ts` (AC-3).
- `src/wiring.test.ts`: path and descriptor checks through the real
  wiring (AC-3).
- `README.md`, `docs/current/runbooks/deploy-cloudflare.md` (AC-7).
- `docs/records/verification/TASK-005-case-insensitive.md` (S1),
  `docs/records/verification/TASK-005-wsl2.md` (AC-6).
- `tmp/patches/TASK-005-ci-refusal.patch`: the `macos-26` and
  `windows-2025` jobs of AC-8; the owner applies it
  (`.github/workflows/` is protected).
- `docs/current/plan.md`: backlog item 1 rewritten to what remains (M2,
  W2, the one-link check on configuration and accepted-state reads); this
  file, closed.

Negative scope:

- No native addon, `native/`, `src/resolver/darwin.ts`,
  `src/write/darwin.ts` or `src/fs/platform.ts` picker: they wait for
  ADR-004's revision.
- ADR-004 Order of work step 1 (Breaks 2 flag assertion, Breaks 5
  segment refusals, fork-path attack test): TASK-006, landed before S2.
- The allowlist on native Linux (ADR-004 W0 leaves it to the owner; Q3).
- A mount check in the reader for filesystems mounted below the root
  (Q5).
- A one-link check on the configuration and accepted-state reads: stated
  as AC-5's boundary, left in plan backlog item 1.
- Case folding in policy or `git check-attr` (Breaks 6), ext4 casefold
  folders beyond AC-5, Obsidian speed over `\\wsl.localhost`.
- No edit to `Makefile`, `scripts/`, `.github/workflows/`, `.agentic/`,
  the constitution or any ADR; no PRD change (Q4); no tag or version.

## Plan

### Case-insensitive mount gap: options

Risk: a caller edits the configuration or reads the audit key through the
vault, because a differently cased path inside the root passes the
outside-root check. Impact 4 (a file outside policy read or changed).
Inherent probability 2 (operator places one of these files in the vault
under another spelling on a case-insensitive mount: drvfs, vfat, exFAT,
CIFS, ntfs3, ext4 casefold, a VM share): score 8.

| Option | Residual P | Residual | Cost |
| --- | --- | --- | --- |
| A. Refuse a drvfs root (WSL allowlist, already in ADR-004) | WSL 1, native Linux 2 | 4 / 8 | none beyond AC-3 |
| B. Identity check: ancestors' (device, inode) against the root (recommended, with A) | 1 | 4 | about 60 lines and tests; a few `stat` calls at start |
| C. Document only | 2 | 8 | README lines |

Impact-4+ chance per deployment-year: inherent 1-10%; residual under B
under 1%, under A alone 1-10% on native case-insensitive mounts and ext4
casefold folders, under C 1-10%. B also refuses a bind mount of the
whole root, which strings miss. Value lost by B: none found. Plan
proceeds on A plus B (Q1).

### Approach

- S1 (independent fix): one function, `insideRoot(rootStat, path)`,
  resolves `path` with kernel semantics and walks up with
  `stat({ bigint: true })`, matching `dev` and `ino` against the root's
  bigint stat; every caller in `config.ts:427-432` and `cli.ts:239` uses
  it and `beneath` goes. `resolveExisting` is revised first:
  - The path is made absolute without lexical normalization (today's
    `resolve()` collapses `link/..` before the kernel follows `link`, so
    the check can inspect another path than the open).
  - `realpath` on the whole path; on `ENOENT` only, the nearest existing
    prefix is realpath'd and the rest kept as a missing suffix, accepted
    only when `lstat` of its first component reports `ENOENT` and no
    suffix component is `.`, `..` or empty.
  - A dangling or looping link, `EACCES`, `ENOTDIR` or an invalid
    component refuses as a configuration error naming the field.
  - The audit file and key keep a no-follow leaf: their parent is
    resolved and checked, the leaf never followed (`file-audit.ts:30`).
- S1 tests, on Linux CI: an injected `stat` mapping a second spelling to
  the root's identity, for all five callers; real fixtures for a
  symlinked root, a missing suffix inside and outside the root, a symlink
  followed by `..` that lands inside the root, and an outside sibling
  whose name extends the root's (`vault2`). A real case-insensitive run
  (macOS APFS temp folder or an ext4 casefold folder) is recorded
  separately in `docs/records/verification/TASK-005-case-insensitive.md`.
- S2 (platform change, after TASK-006): `run()` asks `host.ts` before
  dispatch; on `darwin`, `win32` or WSL `unknown` the four vault commands
  print their line and return 1. `CliDeps` takes the host, so
  `cli.test.ts` covers the three lines on Linux CI with a spy on
  `wiring.loadConfig` that is never called, and runs the three retained
  commands under each refusing host. `root-type.ts` takes the host and a
  `statfs` result; `loadConfig` calls it on the root path, resolver and
  writer create on `/proc/self/fd/<root fd>` with Node's
  `fs.promises.statfs` (no dependency). `wiring.test.ts` drives both
  checks through the real wiring with an injected `statfs`: a refused
  path (no audit file); an allowed path followed by a refused resolver
  descriptor (its root handle and the audit log closed); and, with
  `writes: true`, path and resolver descriptor allowed and the writer's
  held descriptor refused (`wiring.ts:46-60` creates the resolver first),
  both root handles and the audit log closed. The existing
  `unsupported platform` throws stay as defense in depth.
- CI patch: on `macos-26` and `windows-2025`, `npm ci --ignore-scripts`,
  `npm run build`, then the four vault commands with a configuration
  under the job's temp folder (each exits 1 with the platform line, no
  audit file), and `--version`, `diff` and `migrate-config` on sample
  configurations (each exits as on Linux). The owner gets one
  `git apply` command for it in the S2 report.
- Verification per slice: `make verify` once on the final tree of the
  slice (Ubuntu CI is authoritative; on macOS `scripts/test_agentic_gates.py`
  fails, AGENTS.md section 11). Independent review by another model
  family per slice; S2 also gets a security-focused review.

### WSL 2 run (S3)

- Who and where: an agent on an owner-provided Windows 11 x64 machine,
  inside WSL 2 (Ubuntu 24.04 LTS distro); the owner only if WSL or the
  distro needs installing with administrator rights. The record never
  names the machine.
- Tree: the final release code (S1, TASK-006 and S2 landed), cloned into
  the distro's ext4 home; Node 26.15.0; `strace` installed so the
  `renameat2(RENAME_NOREPLACE)` test (`writer.attack.test.ts:254`) runs.
- Before the steps: `findmnt -T /tmp`; when it is not ext4, btrfs or xfs,
  `TMPDIR` is set to an ext4 scratch folder in the distro's home, so test
  fixtures pass the allowlist.
- Steps, each with exit code and output tail in the record (AC-5 rests
  on S1's tests and the case-insensitive record, not on the filesystem:
  ext4 supports per-folder case folding):
  1. `make verify`: zero failures; the only skipped tests are the
     off-Linux ones (list skipped names); the `strace` test is listed as
     run.
  2. `serve` with `writes: true` on an ext4 sample vault: the GNU `mv`
     probe passes and `listening on` prints; stopped with SIGTERM.
  3. `dry-run` and `serve` with the root under `/mnt/c`: exit 1 with the
     AC-3 message; no audit file created.
  4. AC-5 on a real case-insensitive folder: with `sudo`, a tmpfs mounted
     `-o casefold` (or an ext4 image made with `-O casefold`, loop-mounted)
     holding an empty folder set `chattr +F`; root `Vault` inside it, and
     `dry-run` with the configuration, `--prev-config`, audit file, audit
     key and stateDir each under `VAULT`: exit 1, each refused as outside
     the root (the S1 record could not run this on Linux).
- Record fields: subject commit, date, Windows build (`cmd.exe /c ver`),
  Windows-side `wsl.exe --list --verbose` (the tested distro at version
  2) and `wsl.exe --version`, `/etc/os-release` version, `uname -r`, which
  of `WSLInterop` and `WSLInterop-late` exists, `node --version`,
  `TMPDIR`, and `findmnt -T` for the clone, `/tmp`, `TMPDIR` and both
  vaults.

### Rejected

- WSL detection from `WSL_DISTRO_NAME` alone: absent under a systemd
  service.
- `statfs` by path only: a swapped root between check and pin escapes it;
  the held descriptor binds it.
- Refusing in the resolver only: the audit log is opened first, so a
  refused start would leave files behind.
- Order of work step 1 after W0: the accepted ADR orders it first; a
  reorder needs an ADR change (Q2).

### Open questions for the owner (plan proceeds on each default)

- Q1 Case gap: A plus B (recommended), A only, or C.
- Q2 ADR-004 Order of work step 1: separate task, before S2 (TASK-006,
  recommended); or a fourth slice here before S2; or after W0 with an
  accepted ADR-004 change.
- Q3 Allowlist on native Linux too: no, keep ADR-004's WSL-only scope and
  document VM and container shares as unsupported (recommended); yes
  refuses those shares outright but also refuses tmpfs and ZFS hosts.
- Q4 A PRD requirement for supported platforms: none now, ADR-004
  governs until its native revision (recommended); or a CHG draft for
  owner approval in this release.
- Q5 A filesystem mounted below the root: documented as unsupported
  (recommended; the writer already refuses it); or the reader refuses
  entries on another mount, one `fdinfo` read per opened folder. Risk:
  a drvfs or network mount below an allowed root read with untested
  semantics, impact 4, probability 1 (operator mounts one inside the
  vault): score 4 inherent; residual 4 documented, 4 with the refusal at
  probability under 1%; impact-4+ chance under 1% either way.

## Slices

No tracker, so `S1` to `S3` are plan labels only; each slice's commit
carries the `Task: 005` trailer. Landed in order; TASK-006 H1 lands
between S1 and S2 (S1 is independent and can also land after it):

| Key | Scope | Status |
| --- | --- | --- |
| S1 identity | `fix(config)`: AC-5; `config.ts`, `cli.ts` `--prev-config`, tests, case-insensitive record | done |
| S2 platforms | `feat`: AC-1 to AC-4, AC-7; `host.ts`, `root-type.ts`, `cli.ts`, resolver, writer, wiring test, README, runbook, CI patch | done; CI patch awaits the owner |
| S3 evidence | `test`: AC-6 and AC-8, on the final release code; plan backlog; close this task | done |

## Run log

- 2026-12-18: plan gate passed under the standing yes (AGENTS.md section 6): the decision process ran, the planner (Claude) and the other-family reviewer (Codex, session 01a28766-ba92-7133-a29a-4c3007cba031) agree, and a plan is cheap to undo within a week. Codex cleared this plan at a41e040/16cede0 (third review).

- 2026-12-18: S1 landed (AC-5). Gates on the final tree: tsc, eslint,
  `make docs`, `git diff --check`, the Linux suite (exit 0). The real
  case-insensitive record ran on macOS only; Linux needs root (S3 step 4).
- 2026-12-18: S1 fix round for the Codex review (below): same gates on
  the final tree.
- 2026-12-18: S2 landed (AC-1 to AC-4, AC-7). Gates on the final tree:
  tsc, eslint, `make docs`, `git diff --check`, the Linux suite (exit 0).
  Each new test failed on 15e3fe2 (production code there, final tests and
  test support). The CI job for AC-8 is
  `tmp/patches/TASK-005-ci-refusal.patch`, for the owner to apply; its
  steps ran by hand on macOS and passed. Security review of S2: the
  split release pass (below).

## Deviations

- S1: `insideRoot` only walks; resolving is `kernelPath`, one job each.
- S1: `loadConfig` returns `audit.file`, `audit.keyFile` and `stateDir`
  at the location it checked. `accepted.ts` joins `stateDir` lexically,
  so `link/../state`, judged where the kernel resolves it, would
  otherwise be used elsewhere.
- S1: `placementProblem` stats the root, so `--prev-config` needs an
  existing root, as `loadConfig` guarantees; the AC-20 test's fake
  configuration now names a real folder, assertions unchanged.
- S1: the `--prev-config` stat is injected through an optional
  `CliDeps.identityOf`.
- S1: macOS `realpath` returns the on-disk case (APFS and FAT), so the
  case-insensitive record shows refusal before and after; the Linux
  case moved to S3 step 4.
- S2: the descriptor check sits in `openRoot` (`fd.ts`), which the
  resolver and writer share; it closes the root on refusal.
- S2: the wiring takes the check through `wiringWith(rootType)`; the
  test injects `statfs` into the real `rootTypeCheck`. The wiring now
  creates the dry-run resolver, so the same check covers `dry-run`.
- S2: CLI tests of other behavior that run vault commands inject a Linux
  host, since on a macOS development machine the host refusal now comes
  first; their assertions are unchanged.
- S2: README drops the open-flag paragraph: on Windows the host refusal
  now comes first. The flag check stays as defense in depth.

## Independent review

S1 review, Codex (session 01a28787-0897-7a02-9ed6-e0b9c0ff5335), at
912061a: no High. Each claim checked in the code and fixed forward:

- Medium: a procfs magic link (`/proc/<pid>/root`) reads as one path and
  opens another, and the audit files were opened by the original
  spelling. The location, or its nearest existing prefix, must now open
  the file its realpath names, and the audit files are used at the
  checked location.
- Medium: a string `realpath` turns bytes that are not UTF-8 into U+FFFD,
  naming another place. `realpath` now returns bytes, refused unless they
  round-trip through UTF-8.
- Low: tests that already passed on 11c8e61; added an outward `link/..`
  case checking where the audit files and accepted state land.

S1 recheck, Codex (same session), at 9ca4a05: no blocking issue; both
Mediums fixed, the Low partly (the Linux case-folding run stays in S3).
Linux suite on 9ca4a05: 913 passed, 2 skipped.

Plan review, Codex (session 01a28766-ba92-7133-a29a-4c3007cba031):
revise before implementation. Every point is addressed above. Its code
claims were checked at c93d106 and hold:

- `cli.ts:14` imports `wiring.ts`, which imports the Linux resolver and
  writer before dispatch.
- `config.ts:457-458`: `resolveExisting` starts from `resolve(path)`,
  which collapses `..` lexically, and its catch treats every error as a
  missing path; `resolveParent` (`config.ts:448-454`) falls back the
  same way.
- `file-audit.ts:179` and `resolver.ts:141` refuse multiply linked files;
  `readConfigText` (`config.ts:383`) and `readAccepted`
  (`accepted.ts:42-52`) do not; `readAccepted` checks the folder by path
  and opens the file separately.
- `cli.ts:281` opens the audit log before `wiring.tools` pins the root.
- The reader has no mount check; the writer refuses another mount
  (`writer.ts:408-411`).
- AC-4's old markers match both WSL 1 (`Microsoft`) and WSL 2.

Not checkable here: the `WSLInterop-late` name (cited Microsoft WSL
issue 13449); S3 records which name the tested host shows.

Plan re-review, same session, at 7a9862c: hold. The S2 descriptor test
could pass without the writer, since `wiring.ts:46-60` creates the
resolver first (checked): a writes-enabled writer-refusal case is added.
`Refs:` trailers for local labels are dropped.

S2 review: the 0.3.0 split release pass at 57ec942, fresh Claude Fable 5.2
reviewers on the entry-point and file-system slices plus an integration
pass. No blocker in S2's code. Findings: `hostRefusal` passes FreeBSD and
the like, which then leave audit files before "unsupported platform"
(backlog); the new platform and name refusals needed changelog entries
(CHANGELOG.md 0.3.0); the README WSL distro shipped coreutils 9.4 (fixed,
Ubuntu-26.04). Codex is capped, so other-family review is owed.

Reviewer: Codex (plan, S1) and Claude Fable 5.2 (S2, same family as the
author; other-family review owed).
Verdict: accepted

## Outcome

- [x] AC-1: `src/cli.test.ts` "hosts the vault commands refuse" (macOS).
- [x] AC-2: the same suite (native Windows); CI `platform-refusal
  (windows-2025)`.
- [x] AC-3: `src/fs/root-type.test.ts` "the WSL root allowlist"; WSL 2
  run step 3 (`/mnt/c` refused, no audit file).
- [x] AC-4: `src/fs/host.test.ts` "host facts" and `src/cli.test.ts`
  "the stock WSL 2 kernel and native Linux run the vault commands".
- [x] AC-5: S1's identity tests and `TASK-005-case-insensitive.md`; the
  Linux case-folding run is impossible on the stock kernel (AC-6).
- [x] AC-6: `docs/records/verification/TASK-005-wsl2.md`, steps 1 to 3
  pass on ef5b8ce.
- [x] AC-7: README "Platforms", the Cloudflare runbook's WSL 2 section.
- [x] AC-8: PR #13 CI, `platform-refusal (macos-26)` and
  `platform-refusal (windows-2025)` pass on 8103622.
