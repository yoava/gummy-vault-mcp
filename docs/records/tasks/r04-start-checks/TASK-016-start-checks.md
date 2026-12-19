---
status: closed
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

Adversarial review, Claude Fable 5.2, at 5b8d3c6: broken. High: AC-4
compared path strings, so another spelling or a hard link of one file
loaded (audit lines appended to the configuration, the configuration as
the key). Medium: a hard-linked audit log left the key behind; stock
Ubuntu's `/var/log` (`root:syslog` 0775) refuses the example log path
(owner W91, default A taken: the log moves to `/var/lib`). Lows: dry-run
order, dead code, a Linux-only test. All fixed in 1faac54; CI green on
Ubuntu, macos-26 and windows-2025 (run 50548123362).

Security recheck, Claude Fable 5.2, at 1faac54: accepted; no Blocker, High
or Medium; 11 of 15 mutations caught. Follow-ups, not another round:
not-yet-existing files compared by spelling only (README and CHANGELOG
now say so; the code check is in plan backlog item 13), the `baseline`
identity tests and descriptor (backlog item 13), a long CHANGELOG line
(rewrapped).

Reviewer: Claude Fable 5.2, same family as the author: an adversarial
review and one security recheck, accepted. Other-family review is owed:
Codex is capped.
Verdict: accepted

## Outcome

- [x] AC-1: `src/cli.test.ts:333` "the four vault commands refuse %s as
  unsupported before reading any file".
- [x] AC-2: `src/audit/file-audit.test.ts:318-357` and
  `src/config/config.test.ts:1025-1039` (refusals before the key or log
  exists; the log opened in the judged real folder).
- [x] AC-3: `src/cli.commands.test.ts:684` and `:389`,
  `src/wiring.test.ts:194-209`.
- [x] AC-4: the identity and spelling tests in `src/config/config.test.ts`
  and `src/cli.commands.test.ts` (hard links, case spelling, accepted
  state); boundary: files not created yet compare by spelling.
- [x] AC-5: `src/fs/trusted-path.test.ts` (relative path, `..` after a
  missing folder, links, sticky folders).
- [x] AC-6: README "Configuration" and the Cloudflare runbook: replace the
  configuration, do not only `chmod` it.
