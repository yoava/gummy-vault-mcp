---
status: active
release: r05-release-audit
number: 043
size: S
prd: PRD-001.R64
---

# TASK-043 — Refuse a start that cannot check widenings

## Spec

With neither `stateDir` nor `--prev-config`, a start had nothing to compare
the configuration with, so it checked no widening and only warned. Governing:
PRD-001 R64, ADR-003. The owner decides whether it lands (W104).

- AC-1: `serve` refuses before the audit log opens, `dry-run` refuses with the
  same line, and both name the two ways out.

## Scope

Expected: `src/cli.ts`, its tests, `README.md`, ADR-003, the deploy runbook,
`CHANGELOG.md`.

Negative scope: `diff` and `explain`, which need no baseline of their own.

## Plan

`baseline` throws instead of returning none, so its type no longer has an
empty case.

## Independent review

Interim (Claude, fresh context; does not replace Codex): no start without a
comparison found. One Medium, `examples/uploads.example.yaml` set no
`stateDir` and so no longer started, and one Low, the upgrade steps promised
no new `ack`; both fixed. The first Linux run then showed
three Linux-only tests that still started with neither; they now pass
`--prev-config`.
