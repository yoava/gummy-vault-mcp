---
status: closed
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
  writable (the runbook's `2750 <user> cloudflared`) passes. A socket
  folder that does not exist is refused at load: `http.socket: folder
  <path> does not exist; create it before start (tmpfiles.d, or
  RuntimeDirectory= in a system unit)`, so no unjudged folder can be made or linked before the bind.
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
the bind. A file another call creates during the bind can gain group bits
the ambient umask would have removed, never other bits (load refuses those
modes); the start path creates no file concurrently, a stated constraint. Verification: tsc, eslint, `make docs`, `git diff --check`,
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
  inside the root is refused ("must be outside root"); a missing folder was
  first left to fail at the bind.
- Fix round (review of 6a80d69): a missing folder is refused at load; a test
  with an injected `folderOf` proves the path as configured is judged (the
  mutation walking `dirname(place)` fails it); the umask wording says it can
  add group bits to a concurrently created file; the no-chmod proof mocks
  `node:fs` and `node:fs/promises`; CHANGELOG lists the socket-in-root refusal.
  Fixtures that load a configuration now name a socket in a folder that
  exists. Gates again: tsc, eslint, `make docs`, `git diff --check`, full
  vitest under a scratch HOME (985 passed, 137 skipped), name screen 0.
- Gates: tsc, eslint, `make docs`, `git diff --check`, full vitest under a
  scratch HOME (983 passed, 137 skipped), name screen 0.
- Fix round 2 (recheck of 39ea763): existence is decided by the walk that
  judges (`judgeConfigured` takes `missingProblem`; only the socket passes
  it, the key and stateDir still accept `missing`); `folderExists` removed.
  A test removes the folder as the walk reaches its parent; accepting
  `missing` again fails it. The no-chmod proof is a scan of listen.ts
  (comments stripped: no `chmod`, no child process, fs imports exactly
  `{ lstat, unlink }`), proven against `fs.chmodSync`, `fs.promises.chmod`,
  `fsp.chmod`, a named import and a `chmod` child process. README and
  CHANGELOG name tmpfiles.d for the runbook's user unit; `RuntimeDirectory=`
  only for a system unit. The runbook already uses tmpfiles and is unchanged.

## Independent review

Reviewer: Claude Fable 5.2 (tier 1, adversarial; other-family review owed while Codex is capped).
Verdict: accepted
Accepted on a727ac9, after three rounds.

- Round 1 on 6a80d69 found it broken. High: a missing socket folder passed load and was never judged before the bind. Medium: the walk of the path as configured was untested. Low: the umask claim, a gap in the no-chmod proof, and a changelog omission. All were fixed in 39ea763.
- The recheck on 39ea763 found a blocker. A separate existence check let a folder that vanished before the walk pass, in about 14% of racing loads. Fixed in a727ac9: the walk that judges now decides existence.
- Recheck 2 on a727ac9 accepted it: 0 of 20000 racing loads passed. Its last Low (the import check missed multi-line, single-quoted and dynamic imports) and its Nit (the refusal named `RuntimeDirectory=` without the system-unit limit) were fixed in the closing commit. Each named bypass fails the test, by mutation.

## Outcome

- [x] AC-1: the socket's folders are judged at load by the TASK-015 walk, which also decides existence; a missing folder is refused; the runbook's `2750` folder loads.
- [x] AC-2: the socket binds in the real folder judged, at its mode, with no path call after the bind; the umask is restored on success and failure.
- [x] AC-3: README, CHANGELOG and the runbook state the folder rule; tmpfiles.d for a user unit, `RuntimeDirectory=` only in a system unit.
