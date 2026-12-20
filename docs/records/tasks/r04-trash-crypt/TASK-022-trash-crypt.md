---
status: closed
release: r04-trash-crypt
number: 022
size: M
prd: PRD-001.R6
---

# TASK-022 — Refuse a move or delete that takes a note out of git-crypt coverage

## Spec

With writes on, a `delete` (a rename to `.trash/<stamp>/<path>`) or a
`move` whose source is git-crypt covered and whose destination is not
leaves the note at a path a later commit stores in clear text. The server
refuses it (owner decision W94 A; a TASK-020 finding). Governing: PRD-001
R6; ADR-003 (`gitCrypt` coverage, unknown facts fail closed, the write
refusals); ADR-002 (every refusal leaves the vault unchanged).

- AC-1: `move` is refused when any file it moves (a file, or every file in
  a moved folder) is covered at its source and not at its destination.
  Covered to covered and uncovered to anywhere are allowed; TASK-020's
  `required` check on the destination still applies.
- AC-2: `delete` is refused when any file it trashes is covered at its
  source and its `.trash/...` destination is not covered, unless git
  ignores that destination. The path judged is the real one: the writer
  names the stamp before its approval and renames to that path.
- AC-3: unknown coverage at either end refuses (nested repository, probe
  failure).
- AC-4: the refusal names the ways out (uncover the note in
  `.gitattributes`; do it outside the server; for delete, cover or ignore
  `.trash/`), reveals nothing the existing write refusals don't, and is
  audited as `git-crypt-decrypts`.
- AC-5: no change for vaults with no git-crypt coverage, for reads, or
  with writes off; a vault with no `.git` entry is judged without git.
- AC-7: a `move` or `delete` is refused, audited as `git-crypt-rekeys`,
  when any file covered at its source lands at a destination a
  different git-crypt filter covers; the message names the ways out
  (change `.gitattributes`; do it outside the server).
- AC-6: README `## Writes`, ADR-003, CHANGELOG (`### Security`, breaking),
  the plan backlog.

## Scope

Expected: `src/write/writer.ts` (the trash path in the approval),
`src/policy/facts.ts` (`writeRisk` tells "required" from "none";
`ignored`, `filterOf`), `src/view/write-view.ts` (both ends judged),
`src/policy/testing.ts`, tests (`src/policy/facts.test.ts`,
`src/view/write-crypt.test.ts`, `src/view/write-view.test.ts`,
`src/write/writer.test.ts`), `README.md`, `CHANGELOG.md`,
`docs/current/adr/ADR-003-access-rules.md`, `docs/current/plan.md`.

Negative scope: no start check; no change to git discovery caching (two
Lows in the plan); no new dependency or configuration key; restoring from
`.trash/` stays outside the server.

## Plan

`writeRisk` answered "none" both for an uncovered path and for a covered
one whose filter is required; it now answers "required" for the second,
so one fresh probe tells the two ends apart. `WriteView` asks it for
every source and destination of a move or delete and refuses with
`git-crypt-decrypts` when a file goes from a covered path to an
uncovered one. `LinuxWriter.trash` draws its stamp before calling the
approval and passes `.trash/<stamp>/<rel>` in it, so the view judges the
exact destination; a writer that names none is refused as unknown. For
a delete only, an uncovered destination that `git check-ignore` reports
ignored is allowed (the second way out for a delete). TASK-020's `required` check then
runs on every destination, a trash path included.

More restrictive readings taken:

- A source covered by a filter that is not required still counts as
  covered: its move out or delete is refused.
- An ignored destination allows a delete, never a move.
- Every trashed file must be ignored, by git's own answer per path; a
  tracked file, a negated pattern, a git failure, or a path under a
  nested repository is not ignored. System and global ignore files do
  not count.

- A covered trash path needs its filter's `required` setting, exactly
  as a move's covered destination does (TASK-020), for a covered and an
  uncovered note alike, and whether or not git ignores the path.

Rejected: judging a stand-in such as `.trash/x/<path>`, which a pattern
naming a stamp could answer differently; refusing every delete of a
covered note, which leaves no way to delete through the server.

Verification: tsc, eslint, `make docs`, `git diff --check`, the touched
tests, the full suite under a scratch HOME on macOS; CI is the Linux gate.
Review tier 1.

## Run log

- macOS runs the view's decisions over an in-memory writer
  (`write-crypt.test.ts`) and the probes against real git
  (`facts.test.ts`); the tests through the real writer
  (`write-view.test.ts`, `writer.test.ts` "TASK-022") are Linux only and
  first run in CI.
- Review of b4419a1 and 041aaed (Low 2), dispositions:
  1. Low, a move or delete could change the git-crypt key: fixed as
     AC-7. The filter names are asked (`filterOf`, a fresh probe) only
     for files covered at both ends; a name missing there refuses as
     unknown. An ignored trash path does not lift it, the more
     restrictive reading.
  2. Low, README said nothing changes without git-crypt coverage:
     reworded; inside a repository a delete needs git, and a nested
     repository refuses.
- A delete now probes coverage (one `git check-attr`) in every vault
  inside a repository; before, a delete ran no git. Inside a repository
  with git missing or failing, a delete is refused like any other write.

## Independent review

Reviewer: Claude Fable 5.2 (tier 1, adversarial, at 041aaed; recheck at 8abc0e7; other-family review owed while Codex is capped).
Verdict: accepted

- First round: not broken, two Lows. A covered note moved or deleted to a path under a different git-crypt key was allowed, so its next commit would encrypt it for another audience; now refused (`git-crypt-rekeys`, AC-7), as the same harm W94 A refuses. The README's "nothing changes without git-crypt coverage" ignored the nested-repository and git-failure refusals; corrected.
- Recheck: both fixed; the key comparison held for named against default keys, empty and dotted keys, macros, folders with mixed keys and an ignored trash path.
- The Linux-only real-writer tests run in CI, not on the macOS review host; the stamp judged equals the stamp used by code reading and those tests.

## Outcome

- [x] AC-1: `write-crypt.test.ts` "TASK-022 AC-1" (file, folder, a file deep in a folder, required or not; covered to covered under one key, uncovered to anywhere; the destination's `required`); `facts.test.ts` "TASK-022 AC-1".
- [x] AC-2: `write-crypt.test.ts` "TASK-022 AC-2" (refused; the stamped path is the one asked; covered or ignored allows; a covered trash path without `required` refuses; a partly ignored folder refuses; ignoring does not allow a move); `facts.test.ts` "TASK-022 AC-2"; `writer.test.ts` and `write-view.test.ts` "TASK-022" on Linux.
- [x] AC-3: `write-crypt.test.ts` and `facts.test.ts` "TASK-022 AC-3" (unknown at source, destination, one file; silent or failing guard; git missing; nested repository at either end, `.trash/` included).
- [x] AC-4: `write-crypt.test.ts` "TASK-022 AC-4" (message text, audit record, an access-refused caller answered as before with no probe).
- [x] AC-5: `write-crypt.test.ts` and `facts.test.ts` "TASK-022 AC-5" (uncovered notes, reads, no repository without git); writes off is TASK-020 AC-6, unchanged.
- [x] AC-7: `write-crypt.test.ts` "TASK-022 AC-7" (file and folder, move and delete, ignored trash, unset `required`, audit reason; the filter asked only for files covered at both ends; an unnamed filter refuses) and "AC-4" (message); `facts.test.ts` "TASK-022 AC-7".
- [x] AC-6: README `## Writes`, ADR-003 Decision and Consequences, CHANGELOG `### Security`, plan backlog.
