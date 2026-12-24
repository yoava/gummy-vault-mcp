---
status: active
release: r05-release-audit
number: 042
size: S
prd: PRD-001.R64
---

# TASK-042 — Read a state 0.4 recorded with a glob 0.5 refuses

## Spec

TASK-027 refuses a `?` in a limit's or deny's `path` or `name` glob. The
accepted state goes through the same check, as it does the new one for a glob
that only its invisible characters keep valid, so a state 0.4 recorded with one
refused every start, a corrected configuration included, until the operator
moved the state aside and acknowledged everything again. Governing: PRD-001
R64, ADR-003.

- AC-1: such a state loads; any other invalid rule in it still refuses.
- AC-2: the corrected configuration then starts under an `ack` that names
  only the changed rule, and the new state holds no `?`.

## Scope

Expected: `src/policy/rules.ts`, `src/config/accepted.ts`, their tests,
`CHANGELOG.md`, the deploy runbook.

Negative scope: `--prev-config`, which stays judged as a configuration; the
refusal of `?` in a configuration.

## Plan

`loadRules` takes `recorded`, which only the accepted state sets: those rules
are compared as text and never enforced, so the matcher's gap cannot matter. A
recorded glob is judged in the forms 0.4 knew, without the skeleton.

## Independent review

Interim (Claude, fresh context; does not replace Codex): one Medium, the
invisible-character globs, fixed here; the `?` part sound. Codex owed.
