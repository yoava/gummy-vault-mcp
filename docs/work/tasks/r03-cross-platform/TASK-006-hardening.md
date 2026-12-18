---
status: planned
release: r03-cross-platform
number: 006
size: L
prd: PRD-001.R1, R2, R9, R47, R64
---

# TASK-006 — Platform-neutral fail-closed hardening

## Spec

ADR-004 Order of work step 1, which the accepted ADR orders before W0, so
slice H1 lands before TASK-005 S2: open flags asserted (Breaks 2, 10),
fork, stream and Windows-reserved segments refused on every platform
(Breaks 5), and an attack test for the fork path. Two gaps from the owner
auth review 2026-12-18 ship in the same release: the configuration file
has no owner or mode check, and listener settings change without the
start ack.

Today, from code reading:

- `fd.ts:5-7` builds `DIR_FLAGS` and `FILE_FLAGS` at import; on Windows
  `O_NOFOLLOW`, `O_DIRECTORY`, `O_NONBLOCK` and `O_NOCTTY` are undefined
  and `x | undefined` is `x`, so no-follow drops silently. The same holds
  for `writer.ts:110`, `file-audit.ts:30-37`, `file-audit.ts:131`,
  `file-audit.ts:150` and `accepted.ts:52`. `cli.ts:14` imports this code
  through `wiring.ts` before dispatch, so an assertion at import would
  stop the CLI before TASK-005's refusal and the offline commands.
- `validSegment` (`fd.ts:14-23`) accepts `..namedfork` (ADR-004 F8), `:`,
  a trailing dot or space, `NUL.md` and 8.3 aliases (F13). The views
  refuse the fork today only because its segment starts with a dot
  (`vault.ts:51`).
- `readConfigText` (`config.ts:383-400`) opens the configuration with no
  owner or mode check; the audit files and accepted state use
  `requireOwner` (`owner.ts:7`, `file-audit.ts:180`, `accepted.ts:62`).
- `http.socketMode` takes any mode up to 0o777 (`config.ts:260`), and
  `WideningKind` (`diff.ts:23-51`) has no listener kind, so a wider
  socket, another `http.host` or `allowNonLoopback` turned on starts
  without an ack. Every request still needs a valid Access token
  (`handler.ts:53`).

Acceptance:

- AC-1: Every open that relies on `O_NOFOLLOW`, `O_DIRECTORY`,
  `O_NONBLOCK`, `O_NOCTTY`, `O_CREAT` or `O_EXCL` takes its flags from one
  module, which throws, naming the missing flag, at the first open that
  needs a flag that is not a number. Importing any module never throws for
  a missing flag, so `--version`, `diff` and `migrate-config` run where
  the flags are absent (R9; ADR-004 Breaks 2, 10).
- AC-2: `validSegment` also refuses, on every platform, a segment that
  starts with `..`, contains `:`, ends with `.` or a space, is a Windows
  reserved device name (`CON`, `PRN`, `AUX`, `NUL`, `COM0`-`COM9`,
  `LPT0`-`LPT9` and the `¹²³` digit forms, any case, with or without an
  extension), or has the 8.3 alias shape (a base of at most 8 characters
  holding `~` and digits, an extension of at most 3). Resolver, writer
  and views refuse such a path before any lookup, and a walk reports such
  an entry as special (R2; ADR-004 Breaks 5).
- AC-3: An attack test on Linux: a real folder `fork.md` holding
  `..namedfork/rsrc` is served today by `LinuxResolver.openStatus`; after
  H1 a read, and a writer create or move to that path, is refused before
  any segment opens (ADR-004 Order of work 1, F8).
- AC-4: `serve`, `dry-run`, `explain`, `audit` and `--prev-config` refuse
  a configuration file not owned by the server's user, or writable by
  group or other, checked on the descriptor the text is read from, with
  one line naming the file and the fix; `diff` and `migrate-config` read
  without the check (R9, R47; owner auth review 2026-12-18).
- AC-5: A listener change starts only as Q3 decides: on the default, a
  `http.socketMode` with any bit for other (0o007) is a configuration
  error (R9, R47; owner auth review 2026-12-18).

## Scope

Expected files:

- `src/fs/flags.ts`, `src/fs/flags.test.ts`: the open flag sets, checked
  at use (AC-1).
- `src/resolver/fd.ts`, `src/resolver/resolver.test.ts`,
  `src/write/writer.ts`, `src/write/writer.attack.test.ts`,
  `src/audit/file-audit.ts`, `src/config/accepted.ts`,
  `src/policy/facts.ts`: flags from `flags.ts` (AC-1); segment refusals
  and the fork test (AC-2, AC-3).
- `src/cli.test.ts`: the offline commands with flags absent (AC-1);
  the configuration owner check through `start` (AC-4).
- `src/fs/owner.ts`: the shared group-or-other-write mask, now used by
  `accepted.ts` and the configuration read (AC-4).
- `src/config/config.ts`, `src/config/config.test.ts`: the owner check
  on the configuration read; `socketMode` validation (AC-4, AC-5).
- `README.md`, `docs/current/runbooks/deploy-cloudflare.md`,
  `examples/config.example.yaml`: refused names, the configuration mode,
  the socket mode (AC-2, AC-4, AC-5).
- `docs/current/plan.md`: backlog updated; this file, closed.

Negative scope:

- Non-loopback TCP without authentication (`listen.ts:40` already
  requires it) and pinning a single subject (configuration already does
  it): out of scope by design (owner auth review 2026-12-18).
- Listener widenings in `diff` and the ack (Q3 option A): PRD-001.R64 and
  ADR-003 list the widenings, so they need an owner-approved CHG and
  ADR-003 rewrite first; not here unless Q3 says so.
- Case folding and exact on-disk names (Breaks 6), git environment
  (Breaks 7), owner checks on Windows (Breaks 8): they wait for
  ADR-004's revision.
- No edit to `Makefile`, `scripts/`, `.github/workflows/`, `.agentic/`,
  the constitution or any ADR; no PRD change; no tag or version.

## Plan

### Approach

- H1, tests first: the fork fixture (AC-3) and the flag-absent CLI test
  (AC-1) fail on today's tree.
- `flags.ts` exports one function per flag set; each reads
  `fs.constants` when called, checks every named flag is a number, and
  throws `open flag O_X is missing on this platform` otherwise. Tests
  inject a constants object; `cli.test.ts` mocks `node:fs` constants
  without `O_NOFOLLOW` and runs `--version`, `diff` and
  `migrate-config` (exit as usual) and `serve` (exit 1, the flag line).
- `validSegment` gains the AC-2 rules as one regular expression per
  rule, each with a test naming its rule; `segmentsOf` and the walk
  inherit them.
- H2: `readConfigText` takes an `owned` option; `loadConfig` and the
  `--prev-config` read set it; the check runs `requireOwner` on the
  opened handle's `stat` with the shared 0o022 mask. Tests: another
  owner through an injected `stat`, mode 0o664 and 0o646 refused, 0o600
  and 0o644 accepted, `diff` unaffected.
- H3 (default B): `readHttp` refuses a `socketMode` with any of 0o007;
  `listen.ts:26` keeps its range check as defense in depth. Tests: 0o660
  accepted, 0o604 and 0o666 refused.
- Verification per slice: `make verify` once on the slice's final tree
  (Ubuntu CI authoritative; AGENTS.md section 11). Independent review by
  another model family per slice, security-focused for H1.

### Listener settings: options (Q3)

Risk: a configuration edit widens the listener (a socket other local
users connect to, or a TCP host reachable from the network) and starts
without an ack. Impact 3: every request still needs a valid Access token
(`handler.ts:53`), so the exposure is unauthenticated traffic, refusals
in the audit log and load. Inherent probability 2: score 6. No impact-4+
row, inherent or residual.

| Option | Residual P | Residual | Cost | Value lost |
| --- | --- | --- | --- | --- |
| A. `socketMode` beyond 0o600, a changed `http.host` and `allowNonLoopback` on become widenings | 1 | 3 | CHG to PRD-001.R64 and ADR-003 rewrite, owner-approved first; accepted-state fields; old states read the new fields as none (R64), so each upgrade needs one ack | none |
| B. Refuse other bits (0o007) on the socket (recommended) | socket 1, TCP 2 | 6 | a few lines | a socket open to every local user |
| C. Refuse group or other write (0o022) on the socket | socket 1, TCP 2 | 6 | a few lines | the runbook's `0o660` socket for the `cloudflared` group (`deploy-cloudflare.md:26`) |

B keeps the documented group socket and needs no governance change; A is
the complete fix and can follow as a CHG if the owner wants it.

### Rejected

- Asserting flags at import: the CLI imports the resolver before
  dispatch (`cli.ts:14`), so native Windows would never reach TASK-005's
  refusal or the offline commands.
- Loading `wiring.ts` lazily instead: it moves the import, but
  `config.ts`, `accepted.ts` and `file-audit.ts` would still need the
  check at use.
- Refusing only names starting with `..namedfork`: `..`-prefixed names
  have no other use, and ADR-004 Breaks 5 refuses the prefix.

### Open questions for the owner (plan proceeds on each default)

- Q1 Breaking status: H1 `fix`, H2 and H3 `fix!` with a
  `BREAKING CHANGE:` footer, since they refuse configurations that start
  today (recommended); or all three `fix`.
- Q2 Configuration owned by root: refused like any other owner, as the
  review states (default, recommended: the server's user owns its
  configuration, as with the audit and state files); or accepted too, as
  sshd's StrictModes accepts root.
- Q3 Listener settings: B (recommended), A, C, or B now and A as a CHG.

## Slices

No tracker, so `H1` to `H3` are local labels, each trailed `Task: 006`
and `Refs: H<n>`. H1 lands before TASK-005 S2; H2 and H3 in this release,
in any order.

| Key | Scope | Status |
| --- | --- | --- |
| H1 neutral | `fix(resolver)`: AC-1 to AC-3; `flags.ts`, `fd.ts`, flag users, segment rules, fork test, README | planned |
| H2 config owner | `fix(config)`: AC-4; `config.ts`, `owner.ts`, `accepted.ts`, tests, README, runbook | planned |
| H3 listener | `fix(config)`: AC-5; `config.ts`, tests, example, runbook; closes this task | planned |

## Run log

## Independent review

Pending.

## Outcome

Pending.
