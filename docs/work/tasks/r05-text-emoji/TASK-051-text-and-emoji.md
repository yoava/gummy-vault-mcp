---
status: active
release: r05-text-emoji
number: 051
size: S
prd: PRD-001.R34, PRD-001.R57, PRD-001.R62
---

# TASK-051 — Refuse damaged text; match emoji property values

## Spec

Two findings of a full Codex review, reproduced on `0cce039`.

- AC-1: `create` and `edit` refuse text holding a lone surrogate, and a
  request body that is not valid UTF-8 is refused before it is parsed. Both
  were stored as `U+FFFD` and reported as written.
- AC-2: a limit or deny on a `property` value applies to a note whose value
  differs only by a variation selector or Unicode form (R62), and so does one
  under `not`: the match is unknown, never true, so an upgrade opens no
  note. Case still counts.

## Scope

`src/view/write-view.ts`, `src/http/handler.ts`, `src/policy/selectors.ts`,
their tests, the changelog. Not: the review's other findings.

## Run log

## Independent review

Codex (medium effort) reviewed `0cce039..54c9fdf`.

- Fixed: comparing both spellings as equal loosened a restriction under
  `not` on upgrade, without an ack; normalizing before removing the selector
  missed some spellings; U+FE0E was left out.
- Not taken: `diff` reports a rule edit from one spelling to the other as a
  widening. Under `not` it can be one, so the ack stays.
- Accepted: an edit from one spelling to the other keeps the restriction, so
  it is now allowed where it was refused for shedding it (R63).

## Outcome

Pending
