# Verification — TASK-005 AC-6, the WSL 2 run (S3)

**Verifier:** implementing agent (S3), on an owner-provided Windows 11 x64 machine, inside WSL 2
**Subject:** `ef5b8ce85e11a345a88173d8a007281d487043be` (`r03-release`), cloned from the public remote into the distro's ext4 home, checked out detached
**Date:** 2026-12-19
**Result:** steps 1 to 3 pass; step 4 not run (needs owner, sudo)

## Host facts

| Field | Value |
| --- | --- |
| Windows build (`cmd.exe /c ver`) | Microsoft Windows [Version 10.0.26300.10251] |
| `wsl.exe --list --verbose` | `* Ubuntu  Running  2` (the tested distro at version 2) |
| `wsl.exe --version` | WSL 3.0.5.0; kernel 6.18.58.1-1; WSLg 1.0.79; Windows 10.0.26300.10251 |
| `/etc/os-release` | Ubuntu 26.04.1 LTS (Resolute Raccoon), VERSION_ID 26.04 |
| `uname -r` | `6.18.58.1-microsoft-standard-WSL2` |
| `/proc/sys/fs/binfmt_misc/` | `WSLInterop` exists; `WSLInterop-late` absent |
| `node --version` | v26.15.0 (mise) |
| `TMPDIR` | unset (`/tmp` is ext4, so no override was needed) |
| `findmnt -T /tmp` | `/  /dev/sdd  ext4  rw,relatime,discard,errors=remount-ro,data=ordered` |
| `findmnt -T` clone | same line (ext4) |
| `findmnt -T` sample vault | same line (ext4) |
| `findmnt -T /mnt/c/Windows` | `/mnt/c  C:\  9p  rw,noatime,aname=drvfs;path=C:\;...` |
| `strace` | `/usr/bin/strace` present |

Deviation: the spec names Ubuntu 24.04 LTS; the distro is Ubuntu 26.04.1 LTS, another Ubuntu LTS.

## Setup

```text
$ git clone --branch r03-release <public remote> gummy-vault-mcp-wsl2
$ git checkout ef5b8ce          -> HEAD is now at ef5b8ce fix(config)!: judge every folder above stateDir and the audit key
$ git rev-parse HEAD            -> ef5b8ce85e11a345a88173d8a007281d487043be
$ npm ci --ignore-scripts       -> exit 0; "found 0 vulnerabilities"
```

## Step 1: `make verify`

Command: `make verify` in the clone. Exit code: 0.

```text
Ran 87 tests in 57.158s
OK
 Test Files  41 passed (41)
      Tests  1105 passed | 2 skipped (1107)
   Duration  19.28s (tests 85%, transform 8%, import 7%)

verify: OK (toolchain + build + docs + format + lint + tests)
```

Skipped tests, from a verbose rerun of the two files with skips
(`vitest run src/resolver/resolver.test.ts src/write/writer.attack.test.ts --reporter=verbose`,
exit 0, `60 passed | 2 skipped (62)`):

```text
 ↓ src/resolver/resolver.test.ts > resolver off Linux > PRD-001.R1: refuses to start on an unsupported platform
 ↓ src/write/writer.attack.test.ts > writer under attack on Linux > ADR-002: a bind mount inside the vault is refused (skipped: unshare -rm is denied unprivileged on the Linux test host, apparmor_restrict_unprivileged_userns=1)
 ✓ src/write/writer.attack.test.ts > writer under attack on Linux > ADR-002: the writer's move and delete rename with renameat2(RENAME_NOREPLACE) through the held folder fds 50ms
```

The `strace` test (`renameat2(RENAME_NOREPLACE)`) ran and passed. One skip is the
off-Linux test. The other, the bind-mount test, is skipped because unprivileged
`unshare -rm` is denied on this distro; the spec expected only off-Linux skips, so this
is a recorded deviation. Its coverage on a privileged mount stays with step 4's owner run.

## Step 2: `serve` with `writes: true` on the ext4 sample vault

Sample vault, configuration, audit and state folders were made under the clone's
`scratch/` folder (mode 700); the configuration is `examples/config.example.yaml` with
`root`, `audit.file`, `audit.keyFile`, `http.socket` and `stateDir` pointed there and
`writes: true`. The clone folder needed `chmod go-w` (the distro's umask is 002) to pass
the configuration's ancestor-permission check.

First `dry-run` (exit 0) and `serve` (exit 3) printed the widenings and the required
`ack`; the ack was added to the configuration. Then:

```text
$ node dist/cli.js serve --config scratch/ext4.yaml &   (4 s later: kill -TERM)
listening on ~/Projects/workspace/gummy-vault-mcp-wsl2/scratch/run/ext4.sock
serve_exit=0
```

Exit code 0 after SIGTERM. The GNU `mv` probe passed (`serve` with writes on fails
without a no-replace `mv`); `listening on` printed; the audit log and key were created
under `scratch/audit/`.

## Step 3: root under `/mnt/c` (drvfs, 9p)

Same configuration with `root: /mnt/c/Windows` and fresh audit and state paths.

```text
$ node dist/cli.js dry-run --config scratch/mnt.yaml   -> exit 1
dry-run: invalid configuration:
root: filesystem type 0x1021997 is not supported under WSL; keep the vault in the distro's own ext4, btrfs or xfs filesystem (README "Platforms")

$ node dist/cli.js serve --config scratch/mnt.yaml     -> exit 1
serve: invalid configuration:
root: filesystem type 0x1021997 is not supported under WSL; keep the vault in the distro's own ext4, btrfs or xfs filesystem (README "Platforms")

$ ls -A scratch/audit   (after the two runs, before step 2 served)  -> empty: no audit file created
```

## Step 4: AC-5 on a real case-insensitive folder

Not possible on the supported WSL 2 profile: the stock kernel is built
without `CONFIG_UNICODE` (`zcat /proc/config.gz`: "# CONFIG_UNICODE is not
set"; no `/sys/fs/unicode`), so neither a `casefold` tmpfs nor an ext4
image made with `-O casefold` can be mounted, with or without `sudo`.
Under that profile the root must be ext4, btrfs or xfs and a drvfs root is
refused (step 3), so the root cannot be case-insensitive. AC-5 rests on
S1's injected-identity tests and `TASK-005-case-insensitive.md`, as the
plan provides.
