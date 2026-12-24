---
status: active
release: r05-temp-name
number: 034
size: M
prd: PRD-001.R9
---

# TASK-034 — Judge git-crypt coverage of a write's temporary file

## Spec

A create or edit writes the content to a hidden temporary file beside the
target, then links or renames it. The git-crypt check (TASK-020) judged the
target only, and the temporary name had no extension, so under
`*.md filter=git-crypt` a commit during the write, or after a crash left the
file behind, stored the content in clear text. Governing: PRD-001 R9,
ADR-002, ADR-003.

- AC-1: the temporary name keeps the target's extension as spelled, is
  chosen before the policy decides, and is the only path the content is
  written at before the target.
- AC-2: when a git-crypt filter covers the target, a create or edit is
  refused, with nothing written, unless the same filter covers the temporary
  path or git ignores it. A target git-crypt does not cover is unaffected.
- AC-3: the refusal comes after every other check of the write, names the
  fix, and is audited as `git-crypt-temporary` with the path hashed.

## Scope

Expected: `src/write/writer.ts`, `src/view/write-view.ts`, their tests,
`README.md`, `CHANGELOG.md`, `ADR-002`.

Negative scope: moves and deletes (they write no content); removing
temporary files a crash left behind; no new configuration key.

## Plan

The writer passes the temporary path to its policy callbacks, as a delete
passes its trash path (TASK-022); the view reuses `CryptGuard`. Rejected:
only keeping the extension (an exact-name pattern still misses it); only
documenting `.gvm-*` (nothing enforces it); an unnamed `O_TMPFILE` (Node's
`link` cannot link a descriptor).

The view's tests run on every platform against real git; the writer's run on
Linux only.

## Run log

- The writer's tests are Linux-only; they passed in a Linux container
  before the release.

## Independent review

Interim (Claude, fresh context; does not replace Codex): no finding. In 400
random repositories, real git stored no temporary file of a covered note in
clear text; the writer was a stand-in. Codex owed.
