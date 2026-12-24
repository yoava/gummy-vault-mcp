---
status: active
release: r05-release-audit
number: 044
size: S
prd: PRD-001.R62
---

# TASK-044 — Bound the `**` segments of a rule's path glob

## Spec

The glob library backtracks over each `**` segment. `read` judges a path
before it opens anything, so a caller could name a made-up 32-segment path
that took a glob with five `**` 2.4 to 5.3 s and one with seven 92 s, during
which no other request ran and no time limit fired. It needs an operator rule
holding such a glob. Governing: PRD-001 R62, ADR-003.

- AC-1: a rule whose path glob has more than three `**` segments in any form
  the matchers compile refuses the start, through named selectors too.
- AC-2: an accepted state holding one still loads (as TASK-042).

## Scope

Expected: `src/policy/selectors.ts`, `src/policy/rules.ts`, their tests,
`src/config/accepted.test.ts`, PRD-001, ADR-003, `README.md`, `CHANGELOG.md`.

Negative scope: a linear matcher in place of the library (needs an ADR);
wildcards within one segment, which the library matches in linear time.

## Plan

A selector reports the kind `**`, as it does `?`, and the rule loader refuses
it. Three `**` cost at most about 0.1 s on the worst path measured.

## Independent review

Interim (Claude, fresh context; does not replace Codex), at d093997: sound;
every form of `**` tried is refused as intended. The bound holds for each
glob, not their sum: ten patterns of three `**` took 0.7 s on one made-up
path.
