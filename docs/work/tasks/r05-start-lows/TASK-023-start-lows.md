---
status: active
release: r05-start-lows
number: 023
size: M
prd: PRD-001.R9
---

# TASK-023 — Start-check Lows

## Spec

The start-check findings of plan backlog item 13 (PRD-001.R9, R22, R47).

- AC-1: a group socket under a setgid folder of another group is refused.
- AC-2: the refusals name the fix for a missing `stateDir` with a trailing
  slash, `http.socketMode` written as `0660` or `660` (any leading-zero
  literal is refused, except an octal one under `%YAML 1.1`), and an
  `http.origins` entry with a trailing slash (refused at start).
- AC-3: start files not yet created whose names are equal after NFC and case
  folding, below the nearest existing folder, are refused; the `--prev-config`
  baseline compares the identities of the configuration (from the descriptor
  it was read from) and of `audit.keyFile`.
- AC-4: a failed `close()` keeps the original refusal; a missing name under an
  unsafe folder reports the folder.

## Scope

`src/config/config.ts`, `src/cli.ts`, `src/fs/trusted-path.ts` (export),
their tests, README, CHANGELOG, plan item 13. Not: running as root, CI,
root-path judging, the caller-written-note Low, new keys or dependencies.

## Plan

Reuse `fold` (`src/view/fold.ts`), `judgeSteps` and `requireAbove`.

- AC-1 was fixed by TASK-021; this task adds only its test.
- A `stateDir` with a trailing slash that exists still loads, as before.
- The `trusted-path.ts` pointer of AC-4 was `walkTrusted`, which already
  judges first; the miss was `safeFolder` in `config.ts`.

## Independent review

Pending

## Outcome

Pending
