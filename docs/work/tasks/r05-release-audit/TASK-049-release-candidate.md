---
status: active
release: r05-release-audit
number: 049
size: S
prd: PRD-001.R9
---

# TASK-049 — Ready the 0.5.0 candidate

## Spec

A fresh reader of the release found a test that times out by chance, an
upgrade guide that stops before the switch, and a breaking upload change
not marked as one.

- AC-1: the tests past PATH_MAX build and remove their folders without a
  shell, so the size of the temporary folder does not slow them.
- AC-2: the runbook says how to switch the installed folder to 0.5 and back.
- AC-3: the CHANGELOG marks the stricter Office uploads breaking, with a
  migration.

## Scope

`src/policy/facts.test.ts`, the deploy runbook, `CHANGELOG.md`, the plan.
Not: any product code.

## Plan

- Past PATH_MAX, macOS `/bin/sh` finds its place by reading every parent
  folder. With 100,000 entries in the temporary folder, building a chain
  took 3 to 67 s; in a small folder, under 1 s. Rejected: a longer time
  limit, which hides the cause.

## Run log

- On the same host at load 217 the four tests take under 4 s together.

## Independent review

Pending

## Outcome

Pending
