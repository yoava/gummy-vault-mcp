---
status: closed
release: r04-git-crypt-writes
number: 020
size: M
prd: PRD-001.R6
---

# TASK-020 — Refuse git-crypt writes without the filter's required setting

## Spec

With writes on, the server refuses a write that would put content at a
git-crypt-covered path unless the vault's repository sets the covering
filter's `required` to true (owner decision W40 A, a documented security
feature). Without that setting git commits a file in clear text when its
git-crypt clean filter fails, so a later commit could store a note the
server wrote unencrypted. Governing: PRD-001 R6; ADR-003 (`gitCrypt`
coverage, unknown facts fail closed); ADR-002 (every refusal leaves the
vault unchanged).

- AC-1: create, edit, and the target of a move (every file a moved folder
  lands at) are refused when the target path is git-crypt covered, by the
  coverage the `gitCrypt` selector uses, and the repository's configuration
  does not give the filter's `required` as a git boolean true
  (`git config --type=bool --get`, no shell, system and global config off).
  Unset, false, or a git error refuse.
- AC-2: the same writes succeed when it is set to true (`yes`, `on`, `1`
  count).
- AC-3: the refusal message names the setting and the command that fixes
  it, and reveals nothing the existing write refusals would not.
- AC-4: the setting is read fresh on every covered write, never cached,
  once per call and filter; a change in the main, an included or a
  per-worktree config file is seen on the next write.
- AC-5: unknown coverage (a probe failure inside a repository, or no
  repository but a `.gitattributes` naming git-crypt) refuses the write.
  With no `.git` entry from the root up the vault is in no repository,
  decided without running git, so a host without git writes there.
- AC-6: no behavior change with writes off, for reads, or for paths not
  covered.
- AC-7: README `## Writes`, ADR-003 and the CHANGELOG (`### Security`,
  marked breaking) state the refusal, the reason and the setting.

## Scope

Expected: `src/policy/facts.ts` (the filter name per path, `writeRisk`),
`src/view/write-view.ts` (the guard on create, edit and move),
`src/view/tools.ts` and `src/wiring.ts` (passing the FactStore as the
guard), `src/policy/testing.ts` (a fake guard), tests
(`src/policy/facts.test.ts`, `src/view/write-crypt.test.ts`,
`src/view/write-view.test.ts`, `src/upload/review.test.ts`), `README.md`,
`CHANGELOG.md`, `docs/current/adr/ADR-003-access-rules.md`,
`docs/current/plan.md` (backlog item 3 leaves).

Negative scope: delete (its target is `.trash/`) and a move out of
coverage are not judged; no start check; no new dependency or
configuration key.

## Plan

`FactStore` already probes coverage with `git check-attr`; it now keeps
the covering filter's name instead of a boolean, and `writeRisk` answers
"none", "unrequired" or "unknown" per path, reading
`filter.<name>.required` with one `git config` per call and filter and
keeping nothing: a cache keyed on the main config file would fail open
when an included or per-worktree file turns the setting off. `WriteView` takes the store as a
required `crypt` guard and asks it last: in create's folder approval, in
an edit's change callback (probed beforehand, since the callback may not
await), and at the end of a move's approval, for every file target. The
refusal is `forbidden` with a fixed message; the audit record carries
`git-crypt-unrequired` or `git-crypt-unknown`.

More restrictive readings taken: a named key's path needs its own
filter's setting (`filter.git-crypt-<key>.required`), since that is the
filter git runs; a git error on the config read refuses; a guard that leaves a path out counts as unknown.

Rejected: reading the setting through `FileAccess.coverage`, which
answers nothing unless a rule reads content; an optional guard, which
would default to no check.

Verification: tsc, eslint, `make docs`, `git diff --check`, the touched
tests, the full suite under a scratch HOME on macOS; CI is the Linux gate.
Review tier 1.

## Run log

- The record stays in `docs/work/` with the review pending: a closed
  record needs an accepting review, which follows this commit.
- macOS runs the view's decisions over an in-memory writer
  (`write-crypt.test.ts`); the test through the real writer in
  `write-view.test.ts` is Linux only and first runs in CI.
- Fix round: a vault with no `.git` entry from its root up is settled
  without git, so a host without `git` writes there; inside a repository
  a missing or failing git still refuses (AC-5).
- Review of d4a340d (Medium 1, Low 4), dispositions:
  1. Medium, a repository nested under the root was judged by the outer
     one: fixed, a path below a nested `.git` entry (folder or file) is
     unknown and refused; `facts.test.ts` "TASK-020 AC-5 ... nested".
  2. Low, cached coverage missed `core.attributesFile` set through an
     included or per-worktree config: fixed, a write probes coverage
     fresh; reads keep the cache; `facts.test.ts` "TASK-020 AC-4:
     coverage is probed on every call".
  3. Low, user or global attributes are not counted: documented (README,
     ADR-003); no code or environment change.
  4. Low, a conditional include holds only for the state at the write:
     documented; the fresh read stays (AC-4).
  5. Low, a git dir reached only through `--git-dir` or `core.worktree`
     counts as no repository: accepted and documented.
- Not cured by the setting, reported for a decision: a delete, or a move
  out of coverage, renames a covered note to a path the attribute may
  not cover, where the next commit stores it in clear text.

## Independent review

Reviewer: Claude Fable 5.2 (tier 1, adversarial, at d4a340d; recheck at f459620; other-family review owed while Codex is capped).
Verdict: accepted

- First round: one Medium and four Lows. The Medium was a repository or submodule nested under the root, judged by the outer repository's attributes and setting; reproduced as a clear-text commit. Fixed: a write below a nested `.git` entry is refused. Low 2 (cached coverage stale through an included or per-worktree config) is fixed by probing coverage fresh on every write. Lows 3 to 5 are documented in the README and ADR-003.
- Recheck: P1, P2 and P2b answer unknown and P4 answers unrequired; the nested walk and the fresh probe held against a `.git` at the path's folder, at the root, symlinked folders and a move into a new folder.
- Accepted consequence: every write into a nested repository or submodule is refused, git-crypt or not (fail closed; backlog: judge it with its own git). Informational Low: that refusal tells an allowed writer a hidden `.git` exists above the path.
- Linux CI ran the real-writer test the macOS host skips.

## Outcome

- [x] AC-1: `write-crypt.test.ts` "TASK-020 AC-1" (unset, `false`, a non-boolean; create, edit, file move, folder move, a file deep in a moved folder; vault unchanged) and `facts.test.ts` "TASK-020 AC-1" (unset, false spellings, a failing git).
- [x] AC-2: `write-crypt.test.ts` and `facts.test.ts` "TASK-020 AC-2" (`true`, `yes`, `on`, `1`; a named key by its own setting); `write-view.test.ts` "TASK-020 AC-1, AC-2" on Linux.
- [x] AC-3: `write-crypt.test.ts` "TASK-020 AC-3": the message text, the audit record (hashed paths, reason), an access-refused caller answered as before with no probe, an edit answered by its other checks first.
- [x] AC-4: `facts.test.ts` "TASK-020 AC-4" (one read per call and filter, none for uncovered paths; a change in the main, an included and a per-worktree config file seen on the next call; coverage probed fresh on every call); `write-crypt.test.ts` "TASK-020 AC-4".
- [x] AC-5: `facts.test.ts` and `write-crypt.test.ts` "TASK-020 AC-5" (broken gitlink, a repository or submodule nested under the root, git missing beside a `.git` entry, no repository with a git-crypt mention, a silent or failing guard; git missing with no `.git` entry writes).
- [x] AC-6: `write-crypt.test.ts` "TASK-020 AC-6" (uncovered paths, reads, delete, no write tool with writes off); `facts.test.ts` "TASK-020 AC-6" (coverage answers unchanged).
- [x] AC-7: README `## Writes` and "Runs", ADR-003 Decision and Consequences, CHANGELOG `### Security`.
