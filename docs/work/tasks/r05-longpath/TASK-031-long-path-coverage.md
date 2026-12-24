---
status: active
release: r05-longpath
number: 031
size: S
prd: PRD-001.R65
---

# TASK-031 — Coverage in a vault outside git survives a path too long to stat

## Spec

Backlog item 13's Low (TASK-026): in a vault outside git, a coverage batch
holding a path whose folders are too long to stat by name answered unknown
for every path and dropped the cached discovery, so the next call rescanned.

- AC-1: such a batch answers each path as not covered, with no probe error,
  when the folder too long to open holds no readable note.
- AC-2: a `.gitattributes` too long to read by name in a folder that opens
  (a note beside it, with a shorter name, may still be served) counts as a
  git-crypt mention, so coverage is unknown; the git-crypt mention scan
  skipped it before (TASK-026).
- AC-3: a path asked for in that window, with no `.gitattributes` there,
  is answered from the cached discovery, never by walking the vault again.

## Scope

`src/policy/facts.ts` (`gitCryptMention`, `#noRepoChanged`),
`src/policy/facts.test.ts`, the
plan backlog line. Not: a vault inside git, where a batch holding such a
path still fails closed, because git can read that `.gitattributes` by a
relative path and treating it as absent could cache a stale answer; not
the listing, which still shows a file it cannot read (Linux resolver;
stays in the backlog).

## Plan

- The scan keys such a `.gitattributes` as `unreadable` and returns it as
  the mention; `#noRepoChanged` keys a `.gitattributes` it cannot stat by
  name from its folder's listing (`unreadable` if listed as a file, else
  `absent`), so the cached answer stands and no caller-chosen path forces
  a walk.
- `.git` keys still throw on `ENAMETOOLONG` (no trigger known; no guard
  test, as the paths are fixed).
- Guards, each failing with its fix reverted: the batch test
  (`probeError: ENAMETOOLONG`), the mention test (scan skipping), the
  no-walk test (keying every such file `unreadable`).

## Run log

- A first fixture left a file in the deepest folder, which the test's
  cleanup cannot remove; the suite's own cleanup removed it.

## Independent review

Fable (Claude-only), on the first commit: Medium, a `.gitattributes` in
the window between a note's name and its own was skipped by the scan and,
after the first commit, answered not covered (AC-2, fixed); Low, the catch
also covered `.git` keys (narrowed). Not taken: answering a vault inside
git as racy instead of failing closed (an availability cost only; the
error never reaches a caller). Other-family review owed.

## Outcome

Pending
