# Verification — TASK-005 AC-5 on a real case-insensitive folder

**Verifier:** implementing agent (S1)
**Subject:** the S1 commit (`fix(config)`, on 11c8e61)
**Date:** 2026-12-18

## Scope

TASK-005 AC-5: the configuration, `--prev-config`, `audit.file`,
`audit.keyFile` and `stateDir` under a differently cased spelling of the
root are refused. The automated tests (`TASK-005 AC-5` in
`src/config/config.test.ts` and `src/cli.commands.test.ts`) give a second
spelling the root's identity through an injected stat; this record runs
real case-insensitive folders.

## Evidence

macOS 27.3, temp folder on APFS (case-insensitive, the default), Node
26.15.0. A script built a fresh temp folder with `Vault` as the root and,
through `loadConfig` and `placementProblem` of the compiled code, placed
each file under `VAULT`; a control `stateDir` sat beside the root. Same
output on 11c8e61 (before) and on the S1 tree (after):

```text
case-insensitive: true
configuration file: configuration file: must be outside root
audit.file: audit.file: must be outside root
audit.keyFile: audit.keyFile: must be outside root
stateDir: stateDir: must be outside root
control (outside): accepted
--prev-config: must be outside root
```

macOS `realpath` returns the on-disk case, so the string check already
refused these before S1. The same held on a FAT32 disk image mounted on
macOS: `realpath` of `VAULT` returned `Vault`.

## Not covered

The gap S1 closes is Linux only: there `realpath` keeps the given case
on drvfs, vfat, exFAT, CIFS and ext4 or tmpfs casefold folders. On the
Linux test host a tmpfs casefold mount in a user namespace failed
(`unshare: write failed /proc/self/uid_map: Operation not permitted`;
unprivileged user namespaces are restricted), and every other
case-insensitive mount there needs root. A real Linux run (an ext4 or
tmpfs casefold folder, made with `sudo` inside WSL 2) is added to the S3
WSL 2 run; until then AC-5 on Linux rests on the injected-identity tests.
