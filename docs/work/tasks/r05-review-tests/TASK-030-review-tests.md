---
status: active
release: r05-review-tests
number: 030
size: S
prd: PRD-001.R65, PRD-001.R6
---

# TASK-030 — Tests owed by the 0.4.0 review

## Spec

Three Low backlog items from the other-family review of 0.4.0, all tests.

- AC-1: a PDF `startxref` offset with a sign is read as PDF.js reads it
  (`parseInt` of the characters 0x20 to 0x39 after the keyword, NaN as 0):
  `+` and the exact offset pass, `+` with a wrong offset and `-` refuse.
- AC-2: a conditional include (`includeIf.gitdir:`) is read as git reads it,
  and a change in the included file, to `filter.<name>.required` or
  `core.attributesFile`, is seen on the next call.
- AC-3: a repository-local `core.excludesFile`, set directly or through a
  conditional include, ignores paths, and a change to it is seen on the next
  call.
- AC-4: an allowed inline image passes create, edit and move of html and an
  Office svg part end to end, and a disallowed one refuses at each.

## Scope

`src/upload/pdf-hostile.test.ts`, `src/policy/facts.test.ts`,
`src/e2e.uploads.test.ts`, the three plan backlog lines. Not: product code.

## Plan

- PDF.js `startXRef` (src/core/document.js, upstream 2026-12-09) collects
  0x20 to 0x39 and calls `parseInt`; `startxrefOffset` already matches, so
  only the test is added.
- Each test was checked against a mutation of the code it guards and fails
  there: stopping the offset at `+`; caching `filter.<name>.required`;
  caching coverage in `writeRisk`; `-c core.excludesFile=` on
  `check-ignore`.
- AC-4 runs on Linux only (the writer and resolver), on a Linux host.

## Run log

- The Linux run found TASK-026 AC-3's chain failing under dash (`cd` past
  PATH_MAX); fixed on r05-bounds-land with TASK-026.
- The markup linear-scaling test's 5 s ceiling fails on that host (5.4 s,
  at 0.4.0 too); its ratio passes, and CI passed 0.4.0.

## Independent review

Not required (S)

## Outcome

Pending
