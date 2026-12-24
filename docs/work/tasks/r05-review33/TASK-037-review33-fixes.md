---
status: active
release: r05-review33
number: 037
size: S
prd: PRD-001.R9, PRD-001.R19, PRD-001.R22
---

# TASK-037 — Fixes from the interim review of TASK-033 and TASK-035

## Spec

Findings from an interim, same-family (Claude) review of TASK-033 and
TASK-035, focused on path containment. It does not replace the
other-family review. It found no must-fix.

- AC-1: the start check's quoted `http.paths` entry also escapes DEL, C1
  controls, U+2028/2029 and bidirectional controls, which JSON leaves raw.
- AC-2: a dangling symbolic link as the audit key or log is refused with
  the TASK-033 message, and its target is never created.
- AC-3: the socket-mode refusal names a default ACL on the socket folder
  as a cause, besides a file system that ignores the umask.
- AC-4: the plan's Low entry on the unlink at close covers the mode check
  as well as the group check.

## Scope

`src/config/config.ts`, `src/http/listen.ts`, their tests,
`src/audit/file-audit.test.ts`, plan backlog. Not: reading ACLs (already
in the backlog); the unlink at close itself (needs the listening
descriptor).

## Plan

- AC-1's guard failed with the old `JSON.stringify` quoting restored.
- AC-2 pins behavior that already holds: `O_NOFOLLOW` gives `ELOOP` for a
  dangling link before any create.

## Independent review

Interim same-family review (Fable) of 951d145 and 22146bf found these;
other-family review owed.

## Outcome

Pending
