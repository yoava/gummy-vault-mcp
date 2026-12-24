---
status: active
release: r05-one-link
number: 039
size: S
prd: PRD-001.R19, PRD-001.R47, PRD-001.R64
---

# TASK-039 — One link for the configuration and accepted state

## Spec

Plan backlog 1, TASK-005 AC-5's boundary: the placement check judges a
file's resolved place, so a hard link inside the root to the
configuration or accepted state file was another name for it that no
check saw. The audit log and key already refuse a second link.

- AC-1: at start, the configuration file and `--prev-config` are refused
  when the opened file has more than one link, with one line naming the
  fix.
- AC-2: the accepted state file is refused the same way.
- AC-3: the identity checks (TASK-016 AC-4, TASK-023 AC-3) keep their
  coverage through another spelling of the same file (a linked folder).

## Scope

`src/config/config.ts` (`readOpened`, start reads only: `diff` and
`migrate-config` read without owner checks, as before),
`src/config/accepted.ts`, their tests, `src/cli.commands.test.ts`,
README, plan backlog 1. Not: an outside bind mount of a folder or file
inside the root, or a change after start (still the boundary).

## Plan

- The link count comes from the stat of the opened descriptor, the same
  one the owner check reads. More than one link refuses; zero (the file
  renamed over while open) has no other name, so it passes this check
  (the configuration's placement check then sees the change, TASK-006
  AC-4's descriptor tests).
- Threat: the server's own reads and writes already refuse a second
  link, so the alias serves only a program writing in the vault outside
  the server (a sync tool, an editor). Cost: a hard-link dedup or
  `cp -al` copy of the configuration now blocks a start, hence `!`.
- Tests that used a hard link as a second name of one file now expect the
  one-link refusal; the TASK-023 identity tests use a linked-folder
  spelling instead, so the identity check is still reached.
- Guards: removing either check fails its TASK-039 test.

## Independent review

Interim fresh-context Claude review (does not replace Codex): no
must-fix. Applied: identity checks covered through a linked-folder
spelling in `config.test.ts` too, the threat stated as above, a shared
message naming `find -samefile`, the README boundary for file systems
that report one link. Kept: one problem listed for a file both linked
and wrongly owned (it is refused either way); the audit files' `!== 1`.
Other-family review owed (Codex at its spend cap).

## Outcome

Pending
