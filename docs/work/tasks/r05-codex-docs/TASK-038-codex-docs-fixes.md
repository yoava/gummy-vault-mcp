---
status: active
release: r05-codex-docs
number: 038
size: S
prd: PRD-001.R30, PRD-001.R64
---

# TASK-038 — README fixes from the Codex review of TASK-033, 035 and 037

## Spec

- AC-1: the migrate-config example reads a 0.1 file and writes a new one;
  run on the example configuration, which already uses rules, it exited 1
  and left an empty file.
- AC-2: the upgrade sentence no longer says the ack `diff --config
  <file>` prints serves after an upgrade: that ack hashes against an
  empty configuration, a start against the recorded state, so the README
  points to `dry-run` and the refused start, and says a widening may, not
  must, be found.
- AC-3: the uploads sentence says the example's `types` maps the rest
  except htm while its `uploadTypes` allows a subset.

## Scope

README only. Not: code; the security questions of that review, which
Codex declined as vulnerability discovery and which stay with the
other-family review.

## Plan

- Checked against `src/cli.ts` (diff, migrate, baseline, dry-run and serve
  messages), `src/policy/diff.ts` (hash binds both documents),
  `src/cli.commands.test.ts` (an upgrade with `uploadTypes: []` needs no
  ack) and `examples/uploads.example.yaml`.

## Independent review

Codex (high) at 9d3a2ba: no must-fix; two should-fix and one nit, all
here. AC-2's wording predates TASK-035.

## Outcome

Pending
