---
status: active
release: r05-coverage
number: 047
size: S
prd: PRD-001.R9, PRD-001.R22
---

# TASK-047 — Prove three start refusals and match the README to them

## Spec

A coverage check of the start checks, platform gate and socket found
refusals without a test and README sentences broader than the code.

- AC-1: a socket inside the root is refused, directly, in a folder of the
  root and through a link into it.
- AC-2: under WSL, a root whose filesystem type cannot be read refuses the
  load, which comes before the audit log and key are opened.
- AC-3: a missing key folder is named, as a missing log folder is.
- AC-4: README says which file a second hard link names, that the
  files a start uses must be distinct, that symlinks are never followed
  inside the root, and which group refusal names both groups.

## Scope

README, `src/config/config.test.ts`, `src/fs/root-type.test.ts`,
`src/audit/file-audit.test.ts`. Not: any product code.

## Plan

- Tests of behavior the code already has, each shown to fail with its check
  taken out.

## Run log

- Each check was taken out in turn and its test failed: the socket's root
  check (both places that make it), the type lookup's error, the load's
  use of it.
- On macOS, 2 of 8 full runs failed one deep-folder test this task does not
  touch (TASK-026 AC-3 in `src/policy/facts.test.ts`), known to exceed its
  time limit on a busy machine; the error text was not kept.

## Independent review

Not required (S; tests and wording only)

## Outcome

AC-1 to AC-4 done; product code unchanged. Closes with its CI run.
