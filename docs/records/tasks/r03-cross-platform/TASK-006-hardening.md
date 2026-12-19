---
status: closed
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
  a trailing dot or space, `NUL.md` and 8.3 alias spellings (F13). The
  views refuse the fork today only because its segment starts with a dot
  (`vault.ts:51`). `list` and `search` check their folder with
  `parseFolder` (`path.ts:27-31`, which never calls `validSegment`) and
  then walk the vault (`caller-view.ts:102`, `caller-view.ts:179`,
  `caller-view.ts:227`).
- `readConfigText` (`config.ts:383-400`) opens the configuration with no
  owner or mode check, and its catch turns any error but a
  `ConfigError` into "not readable UTF-8" (`config.ts:394-396`); the
  audit files and accepted state use `requireOwner` (`owner.ts:7`,
  `file-audit.ts:180`, `accepted.ts:62`).
- `http.socketMode` takes any mode up to 0o777, both in `readHttp`
  (`config.ts:260`) and in `listenTarget` (`listen.ts:26`), which
  `validateConfig` calls for every parse, offline commands included
  (`config.ts:326`), and `startServer` calls on the `Config` it is given
  (`server.ts:21`).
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
  extension), or has the 8.3 alias spelling (a base of at most 8
  characters holding `~` and digits, an extension of at most 3). The 8.3
  rule is a spelling filter only: Windows can assign a short name
  without `~`, so refusing exact short-name aliases belongs to W2's
  on-disk checks. The resolver, the writer and the views refuse such a
  path before any lookup; `list` and `search` check an explicit folder
  with the same rules before the vault walk starts. A walk keeps today's
  order (`fd.ts:136-138`): a dot-named entry, `..namedfork` included, is
  skipped unless `includeDot` admits it; any other entry with a refused
  name, or an admitted dot-named one, is reported as special (R2; ADR-004
  Breaks 5).
- AC-3: Attack tests on Linux, with a real folder `fork.md` holding
  `..namedfork/rsrc`, which `LinuxResolver.openStatus` serves today:
  after H1, a resolver read, a writer create at that path, and a writer
  move from and to it are each refused, and each test asserts no segment
  was opened (ADR-004 Order of work 1, F8).
- AC-4: `serve`, `dry-run`, `explain`, `audit` and `--prev-config` refuse
  a configuration file not owned by the server's user, or writable by
  group or other, checked on the descriptor the text is read from; a
  path whose last component is a symbolic link (opened with
  `O_NOFOLLOW`); and a path another user could redirect: every folder a
  lookup of its folder passes, each by `lstat`, from `/` to the real
  folder and each folder holding a symbolic link on the path, must be
  owned by the server's user or root and not writable by group or other,
  except a sticky folder above the real one, and each symbolic link on
  the path must be the server's user's or root's. The file is opened at
  the real folder joined with its last component, non-blocking, so a
  FIFO is refused as not a regular file. ACLs are not checked; the
  README says so. Each refusal is one line naming the file, the folder
  or link, and the fix, and passes through the read's catch unchanged.
  `diff` and `migrate-config` read without these checks (R9, R47; owner
  auth review 2026-12-18; H2 adversarial review F1-F3, recheck 2
  G1-G3).
- AC-5: A listener change starts only as W31 A decided:
  one predicate, `socketModeTooOpen` in `listen.ts` (any bit for
  other, 0o007), decides the socket mode everywhere: `loadConfig` refuses
  it as a configuration error and `startServer` refuses it on a supplied
  `Config`; `listenTarget` keeps only the shared address checks, so
  parsing for `diff` and `migrate-config` accepts such an older
  configuration and they print a warning, from the same predicate, that
  `serve` refuses it (R9, R47; owner auth review 2026-12-18).

## Scope

Expected files:

- `src/fs/flags.ts`, `src/fs/flags.test.ts`: the open flag sets, checked
  at use (AC-1).
- `src/resolver/fd.ts`, `src/resolver/resolver.test.ts`,
  `src/write/writer.ts`, `src/write/writer.attack.test.ts`,
  `src/audit/file-audit.ts`, `src/config/accepted.ts`,
  `src/policy/facts.ts`: flags from `flags.ts` (AC-1); segment refusals
  and the fork tests (AC-2, AC-3).
- `src/view/caller-view.ts`, `src/view/tools.test.ts`: the folder check
  before the walk (AC-2).
- `src/cli.ts`, `src/cli.test.ts`: the offline commands with flags absent
  (AC-1); the configuration owner check through `start` and
  `--prev-config` (AC-4); warnings printed by `diff` and
  `migrate-config` (AC-5).
- `src/fs/owner.ts`: the shared group-or-other-write mask, now used by
  `accepted.ts` and the configuration read (AC-4).
- `src/config/config.ts`, `src/config/config.test.ts`,
  `src/config/config.descriptor.test.ts`: the owner, symlink and folder
  checks on the configuration read; the socket mode warning (AC-4, AC-5).
- `src/http/listen.ts`, `src/http/listen.test.ts`, `src/server.test.ts`:
  the socket mode bound (AC-5).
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
  ADR-003 rewrite first; not here (W31 A chose the refusal).
- Exact Windows short-name aliases, case folding and exact on-disk names
  (Breaks 5 on disk, Breaks 6), git environment (Breaks 7), owner checks
  on Windows (Breaks 8): they wait for ADR-004's revision (W2).
- No edit to `Makefile`, `scripts/`, `.github/workflows/`, `.agentic/`,
  the constitution or any ADR; no PRD change; no tag or version.

## Plan

### Approach

- H1, tests first: the fork fixtures (AC-3) and the flag-absent CLI test
  (AC-1) fail on today's tree.
- `flags.ts` exports one function per flag set; each reads
  `fs.constants` when called, checks every named flag is a number, and
  throws `open flag O_X is missing on this platform` otherwise. Tests
  inject a constants object; `cli.test.ts` mocks `node:fs` constants
  without `O_NOFOLLOW` and runs `--version`, `diff` and
  `migrate-config` (exit as usual) and `serve` (exit 1, the flag line).
- `validSegment` gains the AC-2 rules as one regular expression per
  rule, each with a test naming its rule; `segmentsOf` and the walk
  inherit them. `list` and `search` run `segmentsOf` on a non-root
  folder before the walk and answer `invalid-path`; their tests give a
  vault whose `candidates()` fails the test if called.
- AC-3's no-open assertion: the resolver and writer tests share one
  passthrough `vi.mock` of `node:fs/promises` that records every `open`,
  `lstat` and `opendir` once `LinuxResolver.create` or
  `LinuxWriter.create` returns; each test asserts the refusal reason
  (`outside-root` for the resolver) and zero recorded calls, so a failed
  open attempt or a leaf open also counts (`afterSegment` runs only after
  a successful folder open, `resolver.ts:91-95`).
- Walk tests: a vault holding `fork.md/..namedfork/rsrc` and `a:b.md`;
  without `includeDot` the walk omits the fork entry and reports `a:b.md`
  as special; with `includeDot` admitting it, the fork entry is special.
- H2: `readConfigText` takes an `owned` option; `loadConfig` and the
  `--prev-config` read set it; the check runs `requireOwner` on the
  opened handle's `stat` with the shared 0o022 mask and throws a
  `ConfigError`, so the catch at `config.ts:394-396` keeps it. Tests on
  Linux CI: a foreign owner through an injected descriptor `stat`, real
  `chmod` fixtures (0o664 and 0o646 refused, 0o600 and 0o644 accepted),
  each for the configuration and for `--prev-config` separately, and
  `diff` unaffected.
- H3 (W31 A): `socketModeTooOpen` in `listen.ts`; `loadConfig` and
  `startServer` refuse on it; `validateConfig` adds a warning on it;
  `listenTarget` keeps its address checks and 0..0o777 range; `diff` and
  `migrate-config` print configuration warnings to stderr. Tests: 0o660 accepted, 0o604 and 0o666 refused,
  each through YAML (`loadConfig`, then `serve`) and through
  `startServer` with a supplied `Config`; `diff` and `migrate-config`
  exit as before with the warning.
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
| B. Refuse other bits (0o007) on the socket at the listener (recommended) | socket 1, TCP 2 | 6 | a few lines | a socket open to every local user |
| C. Refuse group or other write (0o022) on the socket at the listener | socket 1, TCP 2 | 6 | a few lines | the runbook's `0o660` socket for the `cloudflared` group (`deploy-cloudflare.md:26`) |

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
- The socket mode bound in `readHttp` only: `startServer` would still
  accept the mode from a supplied `Config`.
- The bound in `listenTarget`: `validateConfig` calls it on every parse
  (`config.ts:326`), so `diff` and `migrate-config` would reject older
  configurations.

### Owner decisions

Answered 2026-12-19 (W27-W31); H2 and H3 may land.

- The two auth-review gaps (configuration owner check, socket mode) are
  fixed here, before the cross-platform change (W27).
- Commit types: H1 `fix`; H2 and H3 `fix!` with a `BREAKING CHANGE:`
  footer, since they refuse configurations that start today (W29).
- Configuration owned by root is refused: the server's user owns its
  configuration, as with the audit and state files (W30).
- Socket bits: refuse any bit for other (0o007); a 0o660 group socket
  stays allowed (W31 A).

## Slices

No tracker, so `H1` to `H3` are plan labels only; each slice's commit
carries the `Task: 006` trailer. H1 lands before TASK-005 S2; H2 and H3
land in this release in either order, and whichever lands
last closes this task.

| Key | Scope | Status |
| --- | --- | --- |
| H1 neutral | `fix(resolver)`: AC-1 to AC-3; `flags.ts`, `fd.ts`, flag users, segment rules, folder check, fork tests, README | landed; Codex review findings fixed |
| H2 config owner | `fix(config)`: AC-4; `config.ts`, `owner.ts`, `accepted.ts`, `cli.ts` tests, README, runbook | landed; adversarial review F1-F3 and recheck 2 G1-G3 fixed |
| H3 listener | `fix(http)`: AC-5; `listen.ts`, `config.ts` warning, `cli.ts` warnings, tests, example, runbook | landed |

## Run log

- 2026-12-18: plan gate passed under the standing yes (AGENTS.md section 6): the decision process ran, the planner (Claude) and the other-family reviewer (Codex, session 01a28766-ba92-7133-a29a-4c3007cba031) agree, and a plan is cheap to undo within a week. Codex cleared this plan at 9ebe3f8 (fourth review); H2 and H3 land only after the owner answers W29 to W31.
- 2026-12-18: H1 landed (AC-1 to AC-3). Each TASK-006 test failed on
  11c8e61 (11 of 11 run, `flags.test.ts` with no module) and passes on the
  H1 tree; the full suite passes on Linux.
  Deviations, each the narrowest safe reading:
  - `accepted.ts`: the temporary state file opens with `createFlags()`
    (`O_NOFOLLOW` added, `O_TRUNC` dropped beside `O_EXCL`), and the state
    read with `privateReadFlags()` (`O_NONBLOCK` added); a separate flag set
    for each would duplicate one.
  - AC-1 has a guard test beyond the plan: no module but `flags.ts`
    imports `constants` from `node:fs` or opens by an `x` flag string.
  - The 8.3 rule reads AC-2 literally: the base holds a `~` and a digit,
    anywhere.
  - The shared recorder (`src/resolver/testing.ts`) records `stat`,
    `readdir`, `readlink`, `realpath`, `readFile`, `mkdir`, `link` and
    `rename` besides `open`, `lstat` and `opendir`.
  - `read` gets its own AC-2 test (`tools.test.ts`): `TypeVault` refuses
    before the resolver is asked.
  - `vault.test.ts`: `a/trailing.` was a `type` denial and is now
    `outside-root`; the assertion moved to the invalid-path test.
- 2026-12-18: H1 review (Codex, session
  01a2878e-5900-7283-84f1-821c0b2119a0), no High; each finding checked in
  the code and fixed forward, each new test red on its parent:
  - Medium: the device-name rule's `.*` missed an extension holding U+2028
    or U+2029; it now matches the stem before the first dot.
  - Medium: `explain` probed git coverage for refused spellings, and the
    no-repository walk read `.gitattributes` in refused folders; `explain`
    now validates `--path` and `--to` before any probe, and the walk skips
    a folder `validSegment` refuses.
  - Low: a missing flag lost its name (resolver reads became
    `unparseable`, the accepted state `cannot read`); the resolver and
    writer check their flag sets at create and the accepted-state read
    computes its flags outside the mapping catch. The CLI tests assert
    that the configuration is the only file opened.
  - Low: the writer's fork test is one case per operation; on 11c8e61 the
    move from the fork path succeeded.
- 2026-12-19: H2 landed (AC-4). Its 12 refusal tests failed on 53d8461
  and pass on the H2 tree; the 7 acceptance cases passed on both.
  Deviations:
  - The check sits in `openConfig`, which `loadConfig` and `--prev-config`
    call; its `owned` argument is required (`DescriptorStat | false`), so
    each caller chooses, and `readConfigText` (`diff`, `migrate-config`)
    passes `false`.
  - `requireOwner`'s owner refusal now names the fix (`chown it to that
    user`), for the audit files and accepted state too.
  - `CliDeps.ownerStat` injects the `--prev-config` descriptor stat.
  - Every test fixture a load reads is written 0600: under umask 002 (the
    Linux test host) it was 0664, which the check refuses.
- 2026-12-19: H3 landed (AC-5). Its 18 refusal and predicate tests
  failed on the H2 tree and pass on the H3 tree; the 4 acceptance cases passed
  on both. Deviations:
  - `validateConfig` adds no warning to `config.warnings`; `diff` (for the
    new file) and `migrate-config` call `socketModeTooOpen` and print its
    line, so they print no other load warning (`migrate-config` would
    otherwise tell the reader to run itself).
  - `socketModeTooOpen` takes the `http` settings and is false without a
    socket: a TCP listener has no mode to judge.
  - The socket line is one constant, `SOCKET_MODE_TOO_OPEN`, shared by the
    load problem, the `startServer` error and the warning.

- 2026-12-19: H2 adversarial review F1-F3 fixed (AC-4). Its 14 new or
  changed tests failed on de4a67f and pass on the fix; the 2 descriptor
  tests (F3) passed on both and fail when the owner stat is a path stat,
  as `loadConfig`'s default or in `openConfig`. Deviations:
  - `diff` and `migrate-config` still open with `"r"`, which blocks on a
    FIFO: AC-1 requires them to run where `O_NONBLOCK` is absent.
  - The checked read uses `privateReadFlags()` (`O_RDONLY`,
    `O_NOFOLLOW`, `O_NONBLOCK`); a configuration set would duplicate it.
  - `requireOwner` takes `"user or root"` for the folder; `loadConfig`
    takes an injected folder stat for the foreign-owner test.
  - A missing `O_NOFOLLOW` now stops `serve` before the configuration is
    opened; the two AC-1 CLI tests expect no open and no no-stateDir
    warning.
  - Two tests that loaded a symlinked configuration or `--prev-config`
    to show the placement check now expect the symlink refusal, and
    show placement through a symlinked folder instead.
  - Placement test folders are created 0755: under umask 002 (the Linux
    test host) `mkdir` made them 0775, which the folder check refuses.

- 2026-12-19: H2 adversarial recheck 2 G1-G3 fixed (AC-4). 11 of its 14
  new or changed tests failed on 79ccf24 (the platform-link test only on
  macOS, where the folder named differs) and pass on the fix. The other
  3 passed on both and each fails under one mutation: the G3 wiring test
  when `wiringWith` injects an always-safe folder stat, the lookup
  failure test when a failed lookup opens the path as given, and the
  foreign-owner folder test, now by `lstat`, when the folder owner goes
  unchecked. Each of the recheck's 13 mutations, ported to the new
  check, and 9 more of the lookup fail a test.
  Deviations:
  - The lookup is an `lstat` walk in place of `realpath`, and also
    judges each folder holding a symbolic link on the path: the real
    folder's ancestors alone pass a folder others replaced with a link
    to a vault folder (the recheck's swap).
  - Each symbolic link on the path must be the user's or root's, so one
    another user plants in a sticky folder is refused.
  - The real folder gets no sticky exception: a file directly in `/tmp`
    stays refused.
  - The recheck's `cfg/alias` link to a vault folder whose every folder
    is safe still loads, as the vault path given directly does: only the
    server's user or root can make that link. The folder-symlink tests
    put the link's target under a folder others may write.
  - A refusal names the real folder, so the `--prev-config` folder test
    names `dir` realpath'd.
  - The G3 test runs on every platform with a Linux host injected; the
    WSL tests' configuration text became the shared `validYaml`.

## Independent review

Plan review, Codex (session 01a28766-ba92-7133-a29a-4c3007cba031), at
7a9862c: hold. Its claims were checked against the code and hold:
`list` and `search` walk after `parseFolder` without `validSegment`
(`path.ts:27-31`, `caller-view.ts:102`, `caller-view.ts:179`,
`caller-view.ts:227`); `startServer` validates the mode through
`listenTarget` (`server.ts:21`, `listen.ts:26`); the read catch would
turn an owner error into "not readable UTF-8" (`config.ts:394-396`).
Not checkable here: Windows assigning a short name without `~` (cited
`fsutil file` page). Each point is addressed above.

Plan re-review, same session, at a41e040: hold on two points, both
checked and holding: `afterSegment` runs only after a successful folder
open (`resolver.ts:91-95`), and `heldEntries` skips dot names before the
special check (`fd.ts:136-138`); `validateConfig` calls `listenTarget`
on every parse (`config.ts:326`). Addressed in AC-2, AC-3, AC-5 and the
Approach.

H1 review, Codex (session 01a2878e-5900-7283-84f1-821c0b2119a0), at
a95b79b: no High, two Medium, two Low, all checked and fixed (Run log).

H1 recheck, same session, at 7282226 (the fix): the flag-name and AC-3
findings fixed; two Medium left: the CLI `explain` path opened the
vault and walked it for git attributes before validating its operands,
and the device stems `NUL .md`, `CONIN$` and `CONOUT$` passed. Both
fixed in TASK-012 (6f5fe8c, 4f27b13). Recheck at 6f5fe8c: no blocking
issue, no new route from a refused spelling to an open, walk or git
probe. A leading space before a device name (` NUL.md`) stays accepted
on Linux; its Windows parity goes with the native-Windows revision
(plan backlog item 1).

H2 and H3 review, Fable (same family; other-family: owed, Codex at its
spend cap), at 4ef2e7c and 2031661: accepted, no High. Each commit built
and passed alone; removing each check failed only its own tests. M1: the
runbook's socket folder lacked setgid, so the socket took the server's
primary group and a non-root cloudflared could not connect (shown on
Linux); fixed to mode 2750. L1: the configuration's folder is not
checked, so a writable folder lets someone repoint a symbolic link;
documented in the README. L3: a stale commit in the Run log; fixed. Not
changed: L2, `listen` applies any mode but `startServer` is its only
caller; L4, no symbolic-link configuration test, and a foreign owner
through `dry-run`, `explain` and `audit` is shown through the mode only.

H2 adversarial review, Fable (same family; other-family: owed), at
de4a67f: not broken; one Medium, two Low, all fixed (Run log). F1: a
note the server writes for a caller is a file the server's user owns,
mode 0644, so it passed the owner check; a configuration that is a
symlink to such a note, or that is replaced in a folder others can
write, could set its own root and rules. Hence the symlink and folder
checks. F2: a FIFO hung the read; it now opens non-blocking. F3: no
test proved the owner check reads the descriptor; the swap test now
does.

H2 adversarial recheck 2, Fable (same family; other-family: owed), at
79ccf24: broken; one Medium, two Low, all fixed (Run log). G1: the
folder was judged by path, one level, so a folder another user could
replace with a symbolic link, or a folder link, loaded a caller's note;
every folder on the lookup is now judged. G2: a macOS folder ACL lets
others write under mode 0700; Linux is the supported server platform,
so the README says ACLs are not checked. G3: no test proved the release
wiring uses the real folder stat; a wiring test now does.

H2 recheck 3, Fable adversary (same family; other-family owed), at
e1b3ded: not broken; no path built loads a file through a folder or link
another user could change. Three Low, fixed: a relative path from a
deleted working folder escaped the configuration error mapping (H1); four
of the walk's guarantees had no test (an unsafe `/`, a link loop, `..`
after a relative link; H2); a file system that ignores ownership passes
the walk, now in the README (H3). Not attacked here: the `stateDir` and
audit key folder checks, one level by path (`accepted.ts`).

Reviewer: Codex (other family) for the plan and H1; Fable (same family;
other-family owed, Codex, Gemini and Grok out) for H2 and H3, an
adversarial review and three rechecks, the last accepted at 7adde8d.
Verdict: accepted

## Outcome

- [x] AC-1: H1, `flags.ts` users refuse without the flag (Run log, H1).
- [x] AC-2: H1, `validSegment` tests on every platform.
- [x] AC-3: H1, Linux fork attack tests assert no open.
- [x] AC-4: `config.test.ts`, `config.descriptor.test.ts`, `wiring.test.ts`
  and `cli.commands.test.ts`: owner, mode, symlinked leaf, every folder
  on the path, FIFO, `--prev-config`; `diff` and `migrate-config`
  unchecked.
- [x] AC-5: `listen.test.ts`, `config.test.ts`, `server.test.ts`,
  `cli.test.ts`: 0o660 accepted, 0o604 and 0o666 refused through YAML and
  a supplied `Config`; `diff` and `migrate-config` warn.

Landed on r03 at 7adde8d under the owner's standing yes ("all-projects
standing-yes approved-and-reviewed", relayed and verified 2026-12-19).
