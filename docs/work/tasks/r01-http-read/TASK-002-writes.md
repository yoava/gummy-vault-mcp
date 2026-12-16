---
status: active
release: r01-http-read
number: 002
size: L
prd: PRD-001.R17, R33-R38, R57-R60
---

# TASK-002 — Writes, move, delete to trash and per-action permissions

## Spec

Implements ADR-002 and PRD-001.R17, R33-R38, R57-R60 for 0.1.

- AC-1: With `writes` false or absent, `tools/list` offers no write tool
  and every write call is refused (R33).
- AC-2: `create` writes a new text file atomically and refuses, unchanged,
  when anything exists at the path (R34).
- AC-3: `read` returns `revision` (SHA-256 hex of the bytes); every write
  returns the new revision.
- AC-4: `edit` with `content` replaces the whole file, with `old`/`new`
  replaces one unique occurrence, with `append` adds to the end; each
  requires the caller's revision and refuses, unchanged, on a stale
  revision, zero or several occurrences (R35, R36, R57).
- AC-5: `move` moves a file or folder to a path where nothing exists, and
  refuses, both paths unchanged, when the target exists (R58).
- AC-6: `delete` moves a file or folder into
  `.trash/<UTC time>-<random>/<path>`; content is never removed (R59).
- AC-7: A call is allowed only if one grant lists the action or `*` and its
  paths cover every touched path: both move ends, every folder descendant;
  exclusions win (R60). A grant may name `email` instead of `subject`.
- AC-8: Writes keep the read view: no hidden segment, allowlisted type,
  size bound, regular single-link files; symlinks, hard links, special
  files and other mounts (`mnt_id`) at any segment or target are refused.
- AC-9: Every write is audited (event = tool, path, `to` for move, bytes,
  outcome); a committed write whose audit fails is reported as committed
  with the audit failure flagged.
- AC-10: Write tools carry MCP annotations: not read-only; move and delete
  destructive.

## Scope

Expected: `src/write/` (new), `src/contracts.ts`, `src/config/config.ts`,
`src/auth/access.ts` (email claim), `src/view/` (grants, caller view,
tools), `src/mcp/tools.ts`, `src/wiring.ts`, tests beside each,
`examples/config.example.yaml`, `README.md`.
Not in scope: deny policy, post-write command (R39), binary writes,
per-connection permissions, openat2 helper, anything under protected
governance paths.

## Plan

Brief: `~/Projects/workspace/gummy-vault-mcp/r01/briefs/TASK-002-writes.md`.

## Run log

- 2026-12-16: implemented in three commits (resolver helpers, writer,
  wiring); tsc, eslint and the whole suite pass on Linux (t14).
- Bind mounts cannot be made unprivileged on the test host (user
  namespaces restricted), so the `mnt_id` refusal is tested with an
  injected mount reader plus a real `/proc/self/fdinfo` parse.
- `strace` on the test host confirms `mv --update=none-fail -T` refuses
  with `renameat2(..., RENAME_NOREPLACE) = -1 EEXIST`; a test asserts it.

## Independent review

## Outcome

AC-1..AC-10 each proven by a named test; see the implementer report.
