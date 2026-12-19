---
status: closed
release: r03-cross-platform
number: 015
size: S
prd: PRD-001.R9, R47
---

# TASK-015 — Judge every folder above stateDir and the audit key

## Spec

TASK-006 AC-4 judges every folder on the configuration path, OpenSSH
StrictModes style. `stateDir` was checked one level by a following `stat`,
and the audit key's folder not at all, so another local user who can write
a folder above either could swap in their own accepted state or key
(PRD-001.R9 fail closed, R47 configuration).

- AC-1: `stateDir` and every folder above it are judged like the
  configuration path, and the accepted-state files are opened through the
  real folder.
- AC-2: the audit key's folder path is judged the same way at load and at
  creation.
- AC-3: refusals are one line naming the folder and the fix.

## Scope

- `src/fs/trusted-path.ts` (new): the walk, extracted from
  `src/config/config.ts`, which imports it (refactor commit, no behavior
  change).
- `src/config/accepted.ts`, `src/config/accepted.test.ts`.
- `src/audit/file-audit.ts`, `src/audit/file-audit.test.ts`.
- `src/config/config.test.ts`: fixture folders made 0700 whatever the
  umask, and the tests for the configured-path walk.
- `README.md` (Configuration, `stateDir`), `docs/current/plan.md` (the
  gap's backlog line).

Out of scope: the audit log file itself; a one-link check on the
accepted-state read (TASK-005 AC-5's boundary).

## Plan

- Commit 1, `refactor(fs)`: move `lookupSteps` and the step judgement out of
  `config.ts` into `src/fs/trusted-path.ts` (`lookupSteps`, `judgeSteps`,
  `FolderStat`); `config.ts` re-exports `FolderStat` and `folderStat`, and
  its messages and tests stay unchanged (AGENTS.md design rule 2).
- Commit 2, `fix(config)!`: `readAccepted` and `writeAccepted` walk
  `stateDir` and open `accepted-rules.json`, its temporary file and the
  folder sync in the real folder; `stateDir` itself keeps its rule (the
  user's, not writable by group or other). `openFileAudit` walks the key's
  folder once and both the read and the creation open the key in the real
  folder. Both take an injected `FolderStat`, as `openConfig` does.
- Tests first: a `stateDir` or key folder under a 0777 non-sticky folder,
  a folder symlink in an exposed folder, a sticky `/tmp` allowed, other
  owners by injected stat, and a link retargeted after the walk.
- Verification: `tsc`, ESLint, `make docs`, `git diff --check`, full
  Vitest, the Linux suite, the name screen.
- Rejected: realpath plus a one-level check (still swappable between the
  check and the open); a second copy of the walk (design rule 2).

## Run log

- Tests that failed before the fix: three in `accepted.test.ts` (exposed
  folder above, folder symlink in an exposed folder, other owners) and four
  in `file-audit.test.ts` (exposed folder above at creation and at load,
  exposed key folder, folder symlink, other owner). The retarget and
  sticky tests pass on the old code: it ignores the injected stat and
  allows sticky folders.
- The Linux run (umask 002) failed a TASK-005 AC-5 fixture whose folder
  above `stateDir` and the key was created 0775; the fixture now sets 0700.

- Adversarial review (Fable, one round) found a High, a Medium and two
  Lows; fixed test first. High: `loadConfig` realpathed `stateDir` and the
  key before any walk, so a link in an exposed folder was never judged on
  the start path; `loadConfig` now walks both as configured
  (`walkTrusted`, problems `stateDir: ...` and `audit.keyFile: ...`), and
  tests go through `loadConfig` and through `serve` and `dry-run`. Medium:
  a missing component returned "nothing accepted" before the steps passed
  were judged; the lookup error now carries them (`passedSteps`) and
  `walkTrusted` judges them as folders above the one to be created, in
  `readAccepted`, `writeAccepted`, the configuration walk and the key. Low:
  `writeAccepted` judged the existing prefix after `mkdir -p`; it now
  judges first and creates only a missing folder. Low 4 (a file as an
  intermediate component reads "is not a folder" instead of "cannot read")
  is left as is. Under umask 002 the walk of the configured path refused
  three TASK-005 AC-5 fixtures whose folders were 0775 (`vault`, `vault2`,
  `real`); they are made 0700, no assertion changed. The README names the refused setups and the fix.

- Recheck (Fable, one round) found a Medium: `loadConfig` realpathed
  `stateDir` and the key's folder before `judgeConfigured` walked them, so
  a link another user planted in a sticky folder before the realpath and
  removed before the walk (a component missing below it) left a location
  through the removed link, which the later walks then judged link-free.
  `walkTrusted` now also returns the location it judged (the real folder, or
  the judged real prefix plus the missing names) and `loadConfig` refuses
  with `stateDir: changed while it was checked` (or `audit.keyFile: ...`)
  when `kernelPath`'s result differs; the root check runs on that location.
  Tests first, with a stat that unlinks the planted link during the walk:
  stateDir missing in the sticky folder, a folder above it, the key's
  folder; all three failed before. Low: `writeAccepted` created a missing
  stateDir with `mkdir -p`, which follows a link planted in between; it now
  creates one level at a time, judging the path before each, and the test
  (a link planted at a missing folder) failed before. Message and scope
  changes the recheck lists: `explain` and `audit` now refuse an unsafe
  stateDir or key path, as does any folder above them that group or other
  may write; a stateDir that is a file now reads `stateDir: cannot look up
  its path` at load, where serve read `<stateDir> is not a folder`.

- Recheck 2 (Fable, one round) closed the race and found a Low: a stateDir
  or key folder spelled in another case or Unicode form than on disk (macOS,
  case-insensitive volumes) was refused as "changed while it was checked".
  It stays refused, fail closed, and the message now reads "... changed while
  it was checked, or is spelled in another case or Unicode form than on disk;
  spell it as on disk" (test in `config.test.ts`, the racing-link case).
  Comparing the existing part by device and inode is a plan backlog
  follow-up.

## Independent review

Reviewer: Claude Fable 5.2, same family as the author: an adversarial review
and two security rechecks, the last accepted. Other-family review is owed:
Codex is capped.
Verdict: accepted

## Outcome

- [x] AC-1: `realStateDir` in `src/config/accepted.ts` walks with
  `lookupSteps`/`judgeSteps` and both reads and writes open in the returned
  real folder; tests "a stateDir under a folder others may write", "reached
  through a folder symlink", "sticky folder such as /tmp", "another user
  owns", "the real folder that was judged"; and through `loadConfig` the configured
  path is walked ("stateDir"/"audit.keyFile" refusals in `config.test.ts`).
- [x] AC-2: `keyPath` in `src/audit/file-audit.ts` runs before
  `loadOrCreateKey`, whose read and creation open its result; tests in
  "every folder on the audit key's path is judged".
- [x] AC-3: each refusal is one `Error` line naming the folder or link and
  the fix (`chmod go-w`, move, or `chown`), asserted verbatim in the tests.
