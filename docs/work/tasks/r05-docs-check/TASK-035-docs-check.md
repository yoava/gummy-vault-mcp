---
status: active
release: r05-docs-check
number: 035
size: S
prd: PRD-001.R22, PRD-001.R30
---

# TASK-035 — Check the 0.5.0 docs against the code

## Spec

Every setting, default, limit, command and flag the README and the
Unreleased release notes state matches the code.

- AC-1: the `ack` list names every widening `diff` reports, including
  a type served as another media type and raised `bounds.responseBytes`
  and `bounds.requestBytes`.
- AC-2: `migrate-config` is described as printing, not rewriting a file.
- AC-3: `explain --to` and exit code 2 are documented.
- AC-4: the uploads example's coverage of the allowlist is stated exactly
  (all but htm).

## Scope

README only. Not: the version string (bumped at release), refused-content
lists item by item, third-party facts.

## Plan

A table of 77 items: 72 matched, 3 mismatched, 2 undocumented; each
non-match verified against the code before the edit. Config keys the
README leaves to `examples/config.example.yaml` stay there.

## Run log

- Adding `htm` to the uploads example would have needed widening its
  agent deny rule too, so the README states the gap instead.

## Independent review

Pending.

## Outcome

Pending
