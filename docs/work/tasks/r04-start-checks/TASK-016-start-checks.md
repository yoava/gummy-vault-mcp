---
status: active
release: r04-start-checks
number: 016
size: M
prd: PRD-001.R9
---

# TASK-016 — Refuse a start before any side effect, on every unsafe path

## Spec

The 0.3.0 release pass (plan backlog item 13) found start checks that come
after a side effect or never come. Each refusal below is one line, comes
before any audit file, key or accepted state is created, and fails closed
(ADR-004 M0 and W0; TASK-006 AC-4 and TASK-015 for the folder rules).

- AC-1: `serve`, `dry-run`, `explain` and `audit` on any `process.platform`
  other than `linux`, `darwin` and `win32` (FreeBSD, for example) exit 1
  with one line naming the platform as unsupported and pointing to README
  "Platforms", before any file is read. macOS and Windows keep their lines.
- AC-2: `audit.file`'s folder path is judged like `audit.keyFile`'s
  (TASK-015 rules: owner the user or root, not group or other writable
  unless sticky, links the user's or root's), at load and where the log
  is opened, which opens in the real folder judged. README drops "The
  audit log's folder is not checked."
- AC-3: with `writes: true`, `dry-run` checks `mv` as `serve` does and
  refuses with the same line where `serve` would; `serve` checks `mv`
  before it creates the audit log or key, so a refusal leaves neither.
- AC-4: `audit.file`, `audit.keyFile`, the configuration file, a
  `--prev-config` file and the accepted-state file under `stateDir` are
  pairwise distinct by kernel location and, for each that exists, by
  device and inode (a hard link, another spelling on a case-insensitive
  volume, a bind mount); a start given two that coincide exits 1 naming
  both. The check runs at start: a change between it and the open is not
  covered.
- AC-5: the trusted path walk refuses a path that is not absolute, and a
  `..` after a missing folder (the kernel cannot resolve it; the lexical
  fold names another place), each with one line; `src/fs/trusted-path.ts`
  gets its own unit tests covering links, `..`, missing folders, sticky
  folders and both refusals.
- AC-6: README and the Cloudflare runbook say to fix a configuration
  others could write by replacing it (write a new file mode 600, then
  rename it over), not by `chmod` alone: a write handle opened earlier
  survives `chmod`.

## Scope

Expected: `src/cli.ts`, `src/cli.test.ts`, `src/wiring.ts`,
`src/wiring.test.ts`, `src/config/config.ts`, `src/config/config.test.ts`,
`src/config/accepted.ts`, `src/audit/file-audit.ts`,
`src/audit/file-audit.test.ts`, `src/fs/trusted-path.ts`, new
`src/fs/trusted-path.test.ts`, `README.md`,
`docs/current/runbooks/deploy-cloudflare.md`, `docs/current/plan.md`
(remove the items done), `CHANGELOG.md` (Unreleased).

Negative scope: the socket items (`src/http/listen.ts`), PDF and upload
items, running as root, message wording for `stateDir` slashes,
`socketMode` and `http.origins`, CI, the root path's own walk, Docker
Desktop root types. No new dependency, configuration key or public
contract.

## Plan

Reuse `walkTrusted`/`judgeSteps` (TASK-015) for AC-2 and AC-5, `findMv`
for AC-3 (move the `mv` check ahead of `wiring.audit` in `serve` and into
the dry-run wiring), and the kernel-location results `loadConfig` already
computes for AC-4. Tests first: each new test fails on 967114c.
Verification: tsc, eslint, `make docs`, `git diff --check`, the touched
test files, then the full suite under a scratch HOME; CI is the Linux
gate. Review tier 1 (file paths): one adversarial Claude Fable round;
recheck only if a fix touches security.

## Run log

- Tests first: 16 new tests failed on 967114c (AC-1 to AC-5), then passed.
  AC-6 is documentation only and has no test.
- Gates on the final tree: tsc, eslint (max-warnings 0), `make docs`,
  `git diff --check`, name screen 0; full vitest under a scratch HOME on
  macOS: 996 passed, 138 skipped (Linux-only), 0 failed.
- `Wiring` gained `checkWrites(config)` and `wiringWith` an optional `mv`
  candidate list (internal interfaces, no public contract); `findMv` is
  exported from `src/write/writer.ts`.
- `dry-run` reports (files, widenings, ack hash) first and checks `mv` last,
  exiting 1 with the refusal; `serve` checks it after the ack check and
  before the audit log: the same order.
- AC-4 names the later file first: `stateDir's accepted-rules.json: must
  differ from audit.file`. `--prev-config` is compared in `src/cli.ts`.
- A missing audit log folder now fails as "cannot look up its folder", as
  the key's does, not with the bare open error.
- Fix round 1 (review of 5b8d3c6; Linux CI failed 17 tests on the runner's
  `/var/log`, `root:syslog` 0775): AC-4 also compares device and inode (config
  from its read descriptor, `--prev-config` likewise); fixtures and examples
  moved to `/var/lib`; `dry-run` order; dead `..` branch removed from
  `writeAccepted`; the writes-off `checkWrites` test runs on any host.
  Gates: tsc, eslint (max-warnings 0), `make docs`, `git diff --check`, name
  screen 0, full vitest under a scratch HOME on macOS: 1003 passed, 139
  skipped, 0 failed; no `/var/log` left in `src`.
- Deviations: `mv` is probed twice per `serve` (`checkWrites`, then
  `LinuxWriter.create`); a `mv` removed between the two leaves the audit
  files. Accepted: the window is the start itself.

## Independent review

## Outcome

Pending.
