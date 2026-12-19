---
status: active
release: r04-socket
number: 017
size: M
prd: PRD-001.R22
---

# TASK-017 — Judge the socket's folder and create the socket at its mode

## Spec

Two Codex findings on TASK-006 (plan backlog item 13): `chmod` after bind
(`src/http/listen.ts:81`) follows a link swapped into a folder others can
replace, and the socket's folder path is never judged. The folder rule of
TASK-006 AC-4 and TASK-015 extends to `http.socket`.

- AC-1: at start, `serve` judges every folder on `http.socket`'s path
  with the TASK-015 walk (owner the user or root; not group or other
  writable unless sticky above the real folder; links the user's or
  root's) and refuses with one line naming the folder and the fix, before
  the audit log or key is created. A setgid folder that is not group
  writable (the runbook's `2750 <user> cloudflared`) passes.
- AC-2: the socket is bound in the real folder judged, and is created at
  `http.socketMode` directly (umask `0o777 & ~mode` around the bind, then
  restored); no `chmod` follows the bind. A test shows the mode after bind
  and that no `chmod` call happens.
- AC-3: README and the Cloudflare runbook state the folder rule for the
  socket and name the refused setups (a socket folder others may write,
  such as one created under umask 002; a socket directly in `/tmp`).

## Scope

Expected: `src/http/listen.ts`, `src/http/listen.test.ts`,
`src/config/config.ts` (load-time judgment, if that is where the other
walks run), `src/config/config.test.ts`, `README.md`,
`docs/current/runbooks/deploy-cloudflare.md`, `docs/current/plan.md`
(remove the item closed), `CHANGELOG.md` (Unreleased).

Negative scope: the socket's group under a setgid folder (needs an owner
decision on which group is right), TCP listening, everything in
TASK-016's scope. No new dependency, configuration key or public contract.

## Plan

Reuse `walkTrusted` from `src/fs/trusted-path.ts` and the
`judgeConfigured` pattern in `src/config/config.ts`. Tests first; each new
test fails on 967114c. The umask is process-wide: it is set only around
the bind, as the current code already does with `0o177`, and only ever
removes bits. Verification: tsc, eslint, `make docs`, `git diff --check`,
the touched tests, then the full suite under a scratch HOME; CI is the
Linux gate. Review tier 1 (network, file paths): one adversarial Claude
Fable round; recheck only if a fix touches security.

## Run log

- Tests first (`TASK-017 AC-n`): 11 of 13 failed on 967114c; the setgid and
  sticky-ancestor cases pass there by design.
- `loadConfig` judges `http.socket`'s folder with `leafOutside` and
  `judgeConfigured` (as the key) and returns the socket in the real folder
  judged; `listen` binds under umask `0o777 & ~mode` and no longer chmods.
- Choices the task left open, taken from the reused helpers: a socket folder
  inside the root is refused ("must be outside root"); a missing folder is
  not refused at load (the bind fails). The umask is process-wide: a file
  another thread creates during the bind gets fewer bits, never more.
- Gates: tsc, eslint, `make docs`, `git diff --check`, full vitest under a
  scratch HOME (983 passed, 137 skipped), name screen 0.

## Independent review

## Outcome

Pending.
