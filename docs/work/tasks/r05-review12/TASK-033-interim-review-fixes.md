---
status: active
release: r05-review12
number: 033
size: S
prd: PRD-001.R9, PRD-001.R19, PRD-001.R22
---

# TASK-033 — Fixes from the interim review of TASK-005 S2, 007, 012, 014 to 022

## Spec

Lows from an interim, same-family (Claude) security review of the tasks
owed an other-family review. It does not replace that review.

- AC-1: the start check quotes a refused `http.paths` entry, so a control
  character in it cannot split the line.
- AC-2: an audit key or log whose last component is a symbolic link is
  refused with one line naming the fix, not the raw `ELOOP` error.
- AC-3: the socket's mode is read back after every bind, with or without
  a group; one wider or narrower than `socketMode` (a mount that ignores
  the umask) closes and removes the socket, and connections are dropped
  until it is verified.

## Scope

`src/config/config.ts`, `src/audit/file-audit.ts`, `src/http/listen.ts`,
their tests, README (socket mode), plan backlog. Not: findings recorded in
the backlog (WSL rebuilt kernel, ACLs on the socket folder, macOS group
prediction); not the upload checks.

## Plan

- Groups reviewed one at a time: platform (005 S2, 014), state and start
  (015, 016), socket (017, 021), git-crypt writes (020, 022, 012's
  non-upload files). The upload checks were not part of this review.
- Each guard failed before its fix.
- Not taken: a refused start can leave a new audit key (moving the key
  creation only changes which file remains; the key is private and
  reused).

## Run log

- TASK-021 AC-5's test now lets the host read the bound socket, as AC-3
  reads its mode without a group; no group is looked up.

## Independent review

Interim same-family review (Fable) found these; other-family review owed.

## Outcome

Pending
