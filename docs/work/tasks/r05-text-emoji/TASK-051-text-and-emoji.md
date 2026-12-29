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
- AC-2: a `property` selector matches a text value with or without the emoji
  variation selector, and in either Unicode form (R62). Case still counts.

## Scope

`src/view/write-view.ts`, `src/http/handler.ts`, `src/policy/selectors.ts`,
their tests, the changelog. Not: the review's other findings.

## Run log

## Independent review

## Outcome

Pending
