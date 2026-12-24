---
status: active
release: r05-unsafe-msg
number: 032
size: S
prd: PRD-001.R9, PRD-001.R47
---

# TASK-032 — Name the unsafe folder above a file or a link loop

## Spec

Backlog item 13's Low: a configuration path, stateDir or other judged
folder whose lookup stops at a file or a link loop under a folder others
may write reported `cannot open` (or the lookup error), not the folder.

- AC-1: a configuration path through a file or a link loop under such a
  folder names that folder; without it, `cannot open` as before.
- AC-2: a stateDir through a file or a link loop under such a folder names
  that folder, on read and on write.

## Scope

`src/config/config.ts` (`safeFolder`), `src/fs/trusted-path.ts`
(`walkTrusted`), their tests, the plan backlog line. Not: what is refused
(both cases refused before), only the message.

## Plan

- Judge the folders passed before an `ENOTDIR` or `ELOOP` stop, as before
  an `ENOENT` one; `lookupSteps` already records them.
- Guards, each failing with its half reverted: the configuration test
  (`safeFolder` judging `ENOENT` only), the stateDir test (`walkTrusted`).

## Run log

## Independent review

Not required (S; message only)

## Outcome

Pending
