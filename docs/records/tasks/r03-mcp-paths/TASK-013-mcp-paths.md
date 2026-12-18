---
status: closed
release: r03-mcp-paths
number: 013
size: S
prd: PRD-001.R22
---

# TASK-013 — Serve MCP at configured paths

## Spec

The owner serves two vaults under one hostname, one path each, through a
Cloudflare tunnel that routes by path and passes the path through
unchanged. The server answered MCP only at `/mcp` (PRD-001.R22), so each
instance needs its own paths.

- AC-1: `http.paths`, a non-empty list of distinct exact paths, defaults
  to `[/mcp]`; a path that is not `/` plus unreserved segments, or holds a
  `.` or `..` segment, is a configuration error.
- AC-2: MCP answers at every configured path, matched against the raw
  request target (query aside); any other target, including a trailing
  slash, dot segments, a backslash, a fragment or the absolute form,
  answers 404 after authentication, as before.
- AC-3: The runbook shows path routing for several vaults under one
  hostname and one Access application.

## Scope

`src/config/config.ts`, `src/contracts.ts`, `src/http/handler.ts`,
`src/server.ts`, their tests, `src/http/listen.test.ts` and
`src/cli.test.ts` fixtures, `examples/config.example.yaml`, the Cloudflare
runbook. Not: authentication, the Access audience, prefix matching or path
rewriting.

## Plan

Tests first in `config.test.ts` and `server.test.ts`, then the key.

## Verification

- `tsc`, `eslint` and the full Vitest run on macOS: 799 passed, 123
  skipped; the seven raw-target tests fail on the old URL-parsed match.
- Live Access metadata, read with unauthenticated requests: each path gets
  its own resource (`/.well-known/cloudflare-access-protected-resource/<path>`)
  with the same authorization server, and every path on the hostname is
  covered by the one application, so both instances check its audience.

## Independent review

Reviewer: Claude Fable (same family; Codex capped; other-family: owed).
Verdict: accepted
Finding 1 (Medium): the parsed path let `/x/../mcp`, `//x/mcp`,
`http://x/mcp`, a backslash or a fragment reach MCP on a path the proxy
never routed there; fixed by matching the raw target. Finding 2 (Low):
startup checked paths more loosely than the config reader; it now uses
the same check. Recheck of both fixes: accepted.

## Outcome

- [x] AC-1: `config.test.ts` default, accepted list and eight refusals.
- [x] AC-2: `server.test.ts` serves `/vault-a/mcp`, refuses `/vault-a`,
  a trailing slash and seven raw targets.
- [x] AC-3: `deploy-cloudflare.md` path routing and Access note.
