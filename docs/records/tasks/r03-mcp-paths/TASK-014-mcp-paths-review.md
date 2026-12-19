---
status: closed
release: r03-mcp-paths
number: 014
size: S
prd: PRD-001.R22
---

# TASK-014 — Close Codex's TASK-013 findings

## Spec

Codex's other-family review of TASK-013 (`08f22f5..c4ee788`) found no
bypass and five Low findings; this task closes them.

- AC-1: A request target holding `#` anywhere, query included, answers
  404.
- AC-2: One check, `mcpPathsProblem`, validates `http.paths` at config
  read and at start: non-empty, strings, each at most 256 characters and
  a valid path, none repeated.
- AC-3: The runbook states Cloudflare's slash collapsing, the reserved
  `/cdn-cgi/` prefix, and that a caller the fallback vault grants but
  another does not can tell an unknown path (404) from that vault's
  path (403).

## Scope

`src/config/config.ts`, `src/server.ts`, `src/http/handler.ts`, their
tests, the Cloudflare runbook. Not: uniform responses across instances
(that would change R30's 403 for an ungranted caller).

## Plan

Tests first, then the shared check and the fragment refusal.

## Verification

`tsc`, `eslint` and the full Vitest run on macOS: 806 passed, 123
skipped; the five new tests failed first.

## Independent review

Reviewer: Codex (other family), recheck in the TASK-013 review session.
Verdict: accepted
Four findings closed on the first recheck; the disclosure sentence
overstated who can see paths and was narrowed as Codex wrote it.

## Outcome

- [x] AC-1: `server.test.ts` refuses `/mcp?#f` and `/mcp?x#f`.
- [x] AC-2: `config.test.ts` refuses a 257-character path;
  `server.test.ts` start refuses a duplicate, an empty list, a trailing
  slash and an overlong path.
- [x] AC-3: `deploy-cloudflare.md` multi-vault section.
