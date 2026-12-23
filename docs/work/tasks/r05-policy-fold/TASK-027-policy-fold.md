---
status: active
release: r05-policy-fold
number: 027
size: M
prd: PRD-001.R62
---

# TASK-027 — Match restrictions the way the kernel folds names

## Spec

A Claude-only security review of 0.4.0's policy code found four gaps
(F1 Medium, F2 to F4 Low), each verified against the code before fixing.
Governing: PRD-001 R55, R61, R62; ADR-003 (selectors, limit semantics,
three-valued facts).

- AC-1 (F1): a limit or deny, the dot and trash rule and the segment
  rules match the spellings a Linux casefold folder (ext4 or f2fs `+F`:
  NFD, full case folding, default-ignorable code points dropped) opens as
  the same name: `fold` is a fixpoint, the restriction forms also match
  the skeleton (folded, ignorables dropped, folded again, until stable),
  and the dot, trash and segment rules judge that skeleton. Excepted, and
  recorded under plan backlog item 1: spellings composing across a glob's
  literal and wildcard, and spellings a `not` selector exempts, since it
  is decided on the spelling asked. Allows still need the exact and the
  folded match; U+FE0F stays optional in both (R62).
- AC-2 (F2): a limit keeps nothing for a caller unless an entry names it
  exactly (subject or exact email), then intersects over the entries
  naming it widely; denies stay wide. `diff` decides the same.
- AC-3 (F3): a limit or deny using `?` in a `path` or `name` glob, through
  named selectors and `not` too, is refused at load with a message
  advising `*`; a 0.1 `!` exclusion using `?` does not convert.
- AC-4 (F4): frontmatter parse time for the reviewer's worst shapes is
  measured at 64, 32, 16 and 8 KiB, and the bound keeps the worst case
  under 100 ms on the development host; a timing test with a generous
  budget guards it.
- AC-5: CHANGELOG `Unreleased` (Security, Changed (breaking)), ADR-003
  rewritten in place where matching is described, README where matching
  is explained, PRD-001 R55 and R62, plan backlog.

## Scope

Expected: `src/view/fold.ts`, `src/view/path.ts`, `src/resolver/fd.ts`,
`src/policy/selectors.ts`,
`src/policy/rules.ts`, `src/policy/diff.ts`, `src/policy/vault.ts`,
`src/policy/facts.ts`, `src/config/migrate.ts`, `src/policy/testing.ts`,
tests beside them (`src/view/fold.test.ts` new), `README.md`,
`CHANGELOG.md`, `docs/current/adr/ADR-003-access-rules.md`,
`docs/current/plan.md`, `docs/current/product/PRD-001-gummy-vault-mcp.md`.

Negative scope: no casefold detection or refusal at start (recorded for
the owner); git-crypt attribute coverage of a casefold alias (plan
backlog item 1); search folding (`caller-view.ts`) and 0.1 `grants.ts`
unchanged apart from the shared `fold`; no new dependency or
configuration key.

## Plan

- `fold` repeats its step until stable (at most four; every code point is
  stable after two, `ẞ\u0301` takes four). `skeleton` folds, drops
  `\p{Default_Ignorable_Code_Point}` and folds again, until stable (at
  most four rounds): the kernel folds U+0345 to iota before an ignorable
  drops, so dropping first let NFC move U+0345 behind a following accent.
  A glob selector compiles a fifth matcher over skeletons and
  uses it in wide mode only; the extension selector does the same. The
  skeleton form is checked for a leading `!` or `#` like the others.
- `parseRel` and `validSegment` refuse a segment whose skeleton is
  empty, `.` or `..`; `validSegment` also runs the refused-segment rules
  on the skeleton. `isDotName` (written or skeleton starts with `.`)
  drives the dot rule, the resolver walk and the attribute scan; the
  in-memory test resolver keeps its raw `.` check, which no test needs
  changed.
- `#veto` passes whether any entry names the caller exactly; a limit
  without one removes every action. `diff.ts` `kept` takes the exact refs.
- `?` marks a glob selector's `uses` with the kind `"?"`, which
  propagates through names, `all`, `any` and `not` like the other kinds;
  `loadRules` refuses it for a limit or deny.
- `MAX_FRONTMATTER_BYTES` drops from 64 KiB to 8 KiB.

More restrictive readings taken: refusing `?` rather than making it match
one code point (`ignore` exposes no hook for that, and folding or
dropping ignorables changes a name's length anyway); refusing it only in
limits and denies, since in an allow a miss only grants less; 8 KiB
rather than 16 KiB, which measured up to 57 ms CPU on a loaded host
against under 30 ms; the dot rule treating a written name such as
`\u200B.obsidian` as a dot folder on every filesystem.

Rejected: refusing default-ignorable code points in paths (U+200D joins
emoji sequences); dropping `uniqueKeys` for a linear duplicate check
(64 KiB of nested keys still took 119 ms).

Verification: tsc, eslint, `make docs`, `git diff --check`, the touched
tests and the full suite under a scratch HOME on macOS; Linux suites in
CI. Review tier 1.

## Run log

- The development host ran at load average about 39 during
  measurement; times are CPU milliseconds, best of five.
- `resolver.test.ts` "TASK-027 AC-1" (walk) is Linux only.

## Independent review

Tier 1 (same family), changes requested on e4910d1; fixed in the next
commit:

- M1 (U+0345, an ignorable, then an accent escaped a restriction): fixed
  as above; guard tests in `rules.test.ts` (`υγε\u0345` + U+034F, U+00AD
  or U+200D + U+0301 against `/υγεία/`, `ᾳ\u034F\u0342δης.md` against
  `αῖδης.md`) and `fold.test.ts` (every ignorable, and every mark of
  U+0300 to U+036F after `ε\u0345`, `α\u0345`, `ᾳ`, `ῃ`, `ῳ`). The
  review's `ᾳδης.md` target was a slip: the spelling folds to `αῖδης`.
- L1 (composition across a glob's literal and wildcard) and L2 (`not`
  decided per spelling): not fixed; no matching closes them without the
  on-disk name. Recorded under plan backlog item 1 with the casefold
  refusal, and named as the residual in README, ADR-003 and CHANGELOG.
- L3: sequence fixpoint sweep (folding code points x U+0300 to U+036F)
  and `ẞ\u0301` by name; kills `MAX_FOLD_STEPS = 2`.
- L4: the attribute scan (`facts.ts`) now has a test (a `\u200B.obsidian`
  folder's `.gitattributes` is skipped); `fd.ts` `heldEntries` still has
  only its Linux-only test.
- L5: README, ADR-003, CHANGELOG, PRD-001 R55 and R62 corrected; the
  breaking items moved under `### Changed (breaking)`.
- Not taken: the backslash-before-ignorable nit and the `diff.ts` label
  nit. Owed: a review by another model family; the Linux-only suites.

## Outcome

Pending
