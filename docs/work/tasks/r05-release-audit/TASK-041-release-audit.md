---
status: active
release: r05-release-audit
number: 041
size: L
prd: PRD-001.R19, PRD-001.R47
---

# TASK-041 — Audit the paths no release review covered

## Spec

Audit the write paths, sign-in and sessions, the network listener and the
resource limits, and fix what a failing test or a reproduction proves.

- AC-1: every fix has a test that fails without it.
- AC-2: a stop loses no audit record of a call that ran, and begins no write.
- AC-3: one ordinary note or request cannot hold every caller past
  `bounds.timeMs` or exhaust the heap.
- AC-4: the operator documents state each behavior the audit found
  undocumented.

## Scope

Expected: `src/http/`, `src/server.ts`, `src/cli.ts`, `src/mcp/`,
`src/policy/facts.ts`, `src/view/`, `src/write/writer.ts`,
`src/config/config.ts`, their tests, `README.md`, the deploy runbook and
`CHANGELOG.md`.

Negative scope: `src/upload/`, whose review is owed separately; what the audit
could not prove, which joins the plan's backlog once 0.5.0 is out.

## Plan

One commit per defect. TASK-042 to TASK-044 hold the changes that needed a
decision of their own.

## Independent review

Interim (Claude, fresh context; does not replace Codex), up to b46eb86: one
Medium, a stop ran every queued write, and one Low, the README's list of
unlogged refusals missed `CONNECT`; both fixed. From there to
d093997: no Critical, High or Medium left open; one Low to Medium, `list`
decided on up to 256 files without a pause, fixed. Accepted Lows: one line of
8 MiB still holds the server about a second in `search`; a run of 128 or more
combining marks folds otherwise than plain NFC, so a rule on a tag of dozens
of marks may miss it; `search` in a slow hidden folder may answer "time limit
reached", as `list` did. `src/upload` and the Linux-only suites not covered.
