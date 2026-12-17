---
status: planned
release: r03-cross-platform
number: 005
size: M
prd: PRD-001.R1, R2, R9, R19, R45, R47
---

# TASK-005 — Cross-platform interim: macOS refused, Windows through WSL 2

## Spec

Implement what ADR-004 accepts now (Decision; Order of work 2): M0, macOS
stays unsupported until the native addon, and W0, Windows through WSL 2,
released once a recorded WSL 2 run passes. Also close plan backlog item 1's
case-insensitive mount gap: the outside-root checks compare realpath
strings, and on a case-insensitive mount realpath keeps the given case, so a
differently cased configuration, `--prev-config`, audit file, audit key or
stateDir inside the root passes (R19, R47).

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
  distro's own filesystem and pointing to README "Platforms" (W0).
- AC-3: Under WSL, a root whose `statfs` type is not ext4 (0xef53), btrfs
  (0x9123683e) or xfs (0x58465342) is refused: at `loadConfig` by path, as a
  `root:` configuration error naming the type found (R9), and at
  `LinuxResolver.create` and `LinuxWriter.create` on the held root
  descriptor, so the check binds to the root served. Native Linux is
  unchanged (ADR-004 W0, F14).
- AC-4: The host is WSL when `os.release()` contains `microsoft`
  (case-insensitive) or `/proc/sys/fs/binfmt_misc/WSLInterop` exists;
  either signal applies the allowlist.
- AC-5: The configuration file, `--prev-config`, `audit.file`,
  `audit.keyFile` and stateDir are refused when any existing ancestor of
  their realpath'd location has the root's device and inode, so a
  differently cased spelling or a bind mount of the root is refused like
  the root's own spelling (R19, R47).
- AC-6: A recorded WSL 2 run passes and is filed as
  `docs/records/verification/TASK-005-wsl2.md` (Plan, WSL 2 run); it gates
  the release (ADR-004 W0, F19; R45).
- AC-7: README "Platforms" states Linux supported, Windows through WSL 2
  with setup steps and the `\\wsl.localhost` caveats, macOS unsupported
  until the native addon, and that a vault shared into a Linux VM or
  container from a macOS or Windows host is unsupported; the platform
  badge and the "Requires" line match. The Cloudflare runbook covers
  running the server and `cloudflared` inside the distro with systemd.

## Scope

Expected files:

- `src/fs/host.ts`, `src/fs/host.test.ts`: host facts, `{ platform, wsl }`,
  from injectable `process.platform`, `os.release()` and a file-exists
  probe (AC-4).
- `src/fs/root-type.ts`, `src/fs/root-type.test.ts`: the WSL root
  allowlist, ADR-004's accepted component (AC-3).
- `src/cli.ts`, `src/cli.test.ts`: the platform refusal before any file is
  read (AC-1, AC-2); `--prev-config` through the identity check (AC-5).
- `src/config/config.ts`, `src/config/config.test.ts`: identity-based
  outside-root check replacing `beneath` for every caller; root type at
  load (AC-3, AC-5).
- `src/resolver/resolver.ts`, `src/resolver/resolver.test.ts`,
  `src/write/writer.ts`, `src/write/writer.test.ts`: root type on the held
  descriptor through `root-type.ts` (AC-3).
- `README.md`, `docs/current/runbooks/deploy-cloudflare.md` (AC-7).
- `docs/records/verification/TASK-005-wsl2.md` (AC-6).
- `tmp/patches/TASK-005-ci-refusal.patch`: `macos-26` and `windows-2025`
  jobs that build and assert the refusal; the owner applies it
  (`.github/workflows/` is protected).
- `docs/current/plan.md`: backlog item 1 rewritten to what remains (M2,
  W2, Order of work step 1 if not taken here); this file, closed.

Negative scope:

- No native addon, `native/`, `src/resolver/darwin.ts`,
  `src/write/darwin.ts` or `src/fs/platform.ts` picker: they wait for
  ADR-004's revision.
- ADR-004 Order of work step 1 (Breaks 2 flag assertion, Breaks 5
  segment refusals, fork-path attack test): not here unless the owner
  answers Q2 otherwise. W0 does not depend on it: native Windows is refused
  before the resolver runs, and the Windows-name items are parity issues
  under W2 only (ADR-004 Breaks 5).
- The allowlist on native Linux (ADR-004 W0 leaves it to the owner; Q3).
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
under 1%, under A alone 1-10% on native case-insensitive mounts, under C
1-10%. B also refuses a bind mount of the root, which strings miss. Value
lost by B: none found. Plan proceeds on A plus B (Q1).

### Approach

- S1: one function, `insideRoot(rootStat, path)`, realpaths the nearest
  existing ancestor (existing `resolveExisting`) and walks up with `stat`,
  matching `dev` and `ino` against the root; every caller in
  `config.ts:427-432` and `cli.ts:239` uses it and `beneath` goes. Tests:
  an injected `stat` that maps a second spelling to the root's identity
  (runs everywhere); a real-file case runs where the temp folder is
  case-insensitive (macOS development machine), its output pasted in the
  Run log.
- S2: `run()` asks `host.ts` before dispatch; on `darwin` or `win32` the
  four vault commands print their line and return 1. `CliDeps` takes the
  host so `cli.test.ts` covers both messages on Linux CI, with a
  configuration path that does not exist (proves no file is read).
  `root-type.ts` takes the host and a `statfs` result; called by
  `loadConfig` on the root path and by resolver and writer create on
  `/proc/self/fd/<root fd>` with Node's `fs.promises.statfs` (no
  dependency). The existing `unsupported platform` throws stay as defense
  in depth.
- CI patch: on `macos-26` and `windows-2025`, `npm ci --ignore-scripts`,
  `npm run build`, then `node dist/cli.js serve --config missing.yaml`
  must exit 1 with the platform line and leave no audit file. The owner
  gets one `git apply` command for it in the S2 report.
- Verification per slice: `make verify` once on the final tree of the
  slice (Ubuntu CI is authoritative; on macOS `scripts/test_agentic_gates.py`
  fails, AGENTS.md section 11). Independent review by another model
  family per slice; S2 also gets a security-focused review.

### WSL 2 run (S3)

- Who and where: an agent on an owner-provided Windows 11 x64 machine,
  inside WSL 2 (Ubuntu 24.04 LTS distro); the owner only if WSL or the
  distro needs installing with administrator rights. The record never
  names the machine.
- Tree: the release branch head with S1 and S2, cloned into the distro's
  ext4 home; Node 26.15.0; `strace` installed so the
  `renameat2(RENAME_NOREPLACE)` test does not skip.
- Steps, each with exit code and output tail in the record (AC-5 rests
  on S1's tests: an allowlisted root is case-sensitive):
  1. `make verify`: zero failures; the only skipped tests are the
     off-Linux ones (list skipped names).
  2. `serve` with `writes: true` on an ext4 sample vault: the GNU `mv`
     probe passes and `listening on` prints; stopped with SIGTERM.
  3. `dry-run` and `serve` with the root under `/mnt/c`: exit 1 with the
     AC-3 message; no audit file created.
- Record fields: subject commit, date, Windows build (`cmd.exe /c ver`),
  `wsl.exe --version`, `/etc/os-release` version, `uname -r`,
  `node --version`, `findmnt -T` for the clone, `/tmp` and both vaults.
- Risk: if the distro's `/tmp` is tmpfs, the allowlist refuses test
  fixtures under WSL; record `findmnt -T /tmp` first and use an ext4
  `/tmp` distro (Ubuntu 24.04 default) rather than widen the allowlist.

### Rejected

- WSL detection from `WSL_DISTRO_NAME` alone: absent under a systemd
  service.
- `statfs` by path only: a swapped root between check and pin escapes it;
  the held descriptor binds it.
- Refusing in the resolver only: the audit log is opened first, so a
  refused start would leave files behind.

### Open questions for the owner (plan proceeds on each default)

- Q1 Case gap: A plus B (recommended), A only, or C.
- Q2 ADR-004 Order of work step 1: a separate task after this one in the
  same release (recommended), or a fourth slice here.
- Q3 Allowlist on native Linux too: no, keep ADR-004's WSL-only scope and
  document VM and container shares as unsupported (recommended); yes
  refuses those shares outright but may refuse tmpfs and ZFS hosts.
- Q4 A PRD requirement for supported platforms: none now, ADR-004
  governs until its native revision (recommended); or a CHG draft for
  owner approval in this release.

## Slices

Feat and fix are separate commits, and the WSL 2 evidence needs a run on
another machine, so three slices, landed in order, each trailed
`Task: 005` and `Refs: S<n>`:

| Key | Scope | Status |
| --- | --- | --- |
| S1 identity | `fix(config)`: AC-5; `config.ts`, `cli.ts` `--prev-config`, tests | planned |
| S2 platforms | `feat`: AC-1 to AC-4, AC-7; `host.ts`, `root-type.ts`, `cli.ts`, resolver, writer, README, runbook, CI patch | planned |
| S3 evidence | `test`: AC-6, the WSL 2 record; plan backlog; close this task | planned |

## Run log

## Independent review

Pending.

## Outcome

Pending.
