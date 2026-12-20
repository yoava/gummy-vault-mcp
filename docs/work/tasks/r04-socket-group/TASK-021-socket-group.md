---
status: active
release: r04-socket-group
number: 021
size: M
prd: PRD-001.R22
---

# TASK-021 — Check the socket's group (http.socketGroup)

## Spec

Owner decision W93 A (2026-12-20), closing the Medium of plan backlog item
13 that TASK-017 left out. A Unix socket at a mode with group bits (such as
`0o660`) takes its folder's group when the folder is setgid, and the
server's group otherwise. Nothing checked which group that is, so a folder
with a broad group (such as `users`) let every member connect. The new
optional key `http.socketGroup` is required whenever `http.socketMode`
gives the group a bit; a start refuses unless the socket gets exactly that
group (PRD-001.R22, PRD-001.R9).

- AC-1: `http.socketGroup` accepts a group name or a numeric gid. A name
  resolves through the system's group database (`getent group <name>`, no
  shell, fixed PATH), never by parsing `/etc/group` alone; a name that does
  not resolve refuses the start. The key is an error with TCP listening.
- AC-2: with `socketMode & 0o070` nonzero, a missing `socketGroup` refuses
  the load, naming the key and both fixes (set it, or use `0o600`). With
  `0o600` the key may be left out; when set, the check still runs.
- AC-3: before the bind the server predicts the socket's group (the
  folder's gid when the folder is setgid, else the effective gid) and
  refuses a mismatch before the socket exists. After the bind it lstat-s
  the socket; on another gid it closes the server, removes the socket and
  refuses. Both refusals name the expected and the actual group.
- AC-4: `dry-run`, `explain` and `audit` report the same problem as
  `serve`; `diff` and `migrate-config` treat the key like the other http
  keys.
- AC-5: nothing changes for a TCP listener, or for a `0o600` socket without
  the key.
- AC-6: README, the Cloudflare runbook, CHANGELOG (`Security`, breaking,
  with the migration), the plan and ADR-004's socket row state the key and
  the rule.

## Scope

Expected: `src/http/listen.ts`, `src/http/socket-group.ts` (new),
`src/http/testing.ts`, `src/config/config.ts`, `src/contracts.ts`,
`src/server.ts`, `src/cli.ts`, their tests, `README.md`, `CHANGELOG.md`,
`examples/config.example.yaml`, `docs/current/runbooks/deploy-cloudflare.md`,
`docs/current/plan.md`, `docs/current/adr/ADR-004-cross-platform.md`.

Negative scope: `src/policy` and `src/view` (TASK-020), changing the
socket's group (no `chown`), the socket folder rules of TASK-017, widening
detection in `diff`, any other configuration key, any new dependency.

## Plan

One rule function (`socketGroupRequired`) decides the missing key for load,
start and the warning of `diff` and `migrate-config`, as `socketModeTooOpen`
does. `loadConfig` resolves the group and predicts the socket's group in
the real folder judged, so every command that loads reports it; `listen`
predicts again right before the bind and checks the socket after it.
`getent` runs in `src/http/socket-group.ts`, so `listen.ts` keeps its fixed
import list (the TASK-017 no-chmod proof). Everything is injectable
(`GroupLookup`, `SocketHost`); a real setgid folder and the real `getent`
are Linux-only tests using the process's own groups. Verification: tsc,
eslint, `make docs`, `git diff --check`, the touched tests, then the full
suite under a scratch HOME; CI is the Linux gate. Review tier 1 (network,
file permissions).

Choices the brief left open, the more restrictive taken:

- A group name must be portable (letters, digits, `_`, `.`, `-`, an
  optional trailing `$`, at most 32, not starting with a digit, `.` or
  `-`), so it can never be an option or a gid to `getent`, nor forge a
  field of its answer. Any other group is written as a gid.
- A quoted number (`"989"`) is refused: `getent` would read it as a gid.
- `getent` is run at `/usr/bin/getent`, then `/bin/getent`, not found
  through PATH; any failure other than exit 2 (no such group), and any
  answer that is not exactly that group's entry with one gid, refuses.
- `socketGroup` with `host` and `port` is refused when parsed, so `diff`
  and `migrate-config` refuse it too, as they do a socket with a port.
- A mode with a bit for other users and for the group (`0o666`) without the
  key reports both problems.
- Until the socket's group is checked after the bind, every connection is
  dropped unread, so a socket with the wrong group never serves.
- A start with a group no load resolved (a `Config` built by hand) refuses.

## Run log

- An implementation draft came first, then the tests; 60 tests failed on
  d145317 with the test files copied onto an export of it (the AC-5 cases
  pass there by design).
- The TASK-017 import scan of `listen.ts` now lists `dirname`, and its
  title says what holds: no `chmod`, and after the bind only an lstat of
  the socket or its removal. The refusal text avoids the word `chmod` to
  keep that scan.
- Fixtures that start or load a `0o660` socket now name its group.
- Mutation: without the connection guard, the wrong-group test fails.

## Independent review

Pending: an independent tier 1 review follows the implementing commit.

## Outcome

Pending.
