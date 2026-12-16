---
status: closed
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

Brief: kept outside the repository.

## Run log

- 2026-12-16: implemented in three commits (resolver helpers, writer,
  wiring); tsc, eslint and the whole suite pass on Linux (the test host).
- Bind mounts cannot be made unprivileged on the test host (user
  namespaces restricted), so the `mnt_id` refusal is tested with an
  injected mount reader plus a real `/proc/self/fdinfo` parse.
- `strace` on the test host confirms `mv --update=none-fail -T` refuses
  with `renameat2(..., RENAME_NOREPLACE) = -1 EEXIST`; a test asserts it.

## Independent review

Reviewer: Codex (OpenAI, another model family), two read-only reviews (writer, wiring), plus an independent attack-test agent
Verdict: accepted

- `writer-codex.md`, writer review of 08b8b12 and 3ebe1d2: three high
  findings (held folder relocated, move source replaced after approval,
  `mv` copy fallback), two medium (edit races, success versus durability)
  and one low (trash scaffolding). Fixed in 9d91378: `--no-copy` on every
  `mv`, folders and source re-verified right before the commit, private
  temp files, committed-with-flag results, scaffolding removal.
- `wiring-codex.md`, wiring review of e1f5b4b: folding of bracket
  exclusions (fixed by f6e5d9b and 7c421bb), unchecked parent folders,
  media-type change on move, writes after an audit failure (all three fixed
  in 101c196), unaudited schema rejections (e209776), the `.trash` path
  returned by delete (kept by design, documented in the README).
- `TASK-002-attack-report.md`, independent attack tests (4316bf1, cherry
  picked as 11990c6): 20 pass, 3 expected failures on defects that 9d91378
  fixed; the tests now pass without weakened assertions.
- Grant pattern and audit findings from the 0.1 read-path reviews that
  touched the write path: f6e5d9b, 875c50c; ADR-002 updated in 1cf0b91.
- Deferred: W5, `fsync` of ancestors of newly made folders; V6, the trash
  path stays in the delete result and audit record by design (the caller
  needs it to undo).
- A bind mount inside the vault is not tested: the test host refuses
  unprivileged user namespaces. The `mnt_id` refusal is proven with an
  injected mount reader and a real `/proc/self/fdinfo` parse.

## Outcome

- [x] AC-1: `src/mcp/tools.test.ts` "PRD-001.R33: with writes off, no write tool is listed and a write call is refused"; `src/view/write-view.test.ts` "PRD-001.R33: with writes off the view offers no write tool"; `src/wiring.test.ts` "PRD-001.R33: writes: %s offers write tools: %s"; `src/config/config.test.ts` "PRD-001.R33: writes are off unless set to true".
- [x] AC-2: `src/view/write-view.test.ts` "PRD-001.R34: create writes a new text file and refuses, unchanged, when anything exists there"; `src/write/writer.test.ts` "PRD-001.R34: create writes a new file atomically, makes missing folders and returns its revision" and "PRD-001.R34: create refuses, unchanged, when anything exists at the path".
- [x] AC-3: `src/view/write-view.test.ts` "PRD-001.R36: read returns the revision, the SHA-256 of the bytes, and every write returns the new one"; `src/mcp/tools.test.ts` "PRD-001.R36: with writes on, read adds the revision and writes return their value".
- [x] AC-4: `src/view/write-view.test.ts` "PRD-001.R35, R36, R57: edit replaces, replaces one passage or appends, at the caller's revision" and "PRD-001.R36, R57: edit refuses, unchanged, on a stale revision, zero or several occurrences, or not one mode"; `src/write/writer.test.ts` "PRD-001.R36: update replaces the bytes only at the caller's revision, keeping the file's mode" and "PRD-001.R36: a change between the revision check and the rename refuses, leaving the other writer's bytes".
- [x] AC-5: `src/view/write-view.test.ts` "PRD-001.R58: move moves a file or folder where nothing exists, and refuses, both unchanged, onto anything"; `src/write/writer.test.ts` "PRD-001.R58: move renames a file and a folder, making missing target folders" and "PRD-001.R58: move refuses, both paths unchanged, when anything exists at the target"; `src/write/writer.attack.test.ts` "PRD-001.R58: a target that appears after the writer's own existence check is still never replaced".
- [x] AC-6: `src/view/write-view.test.ts` "PRD-001.R59: delete moves a file or folder into .trash/<UTC time>-<random>/<path> and never removes content"; `src/write/writer.test.ts` "PRD-001.R59: trash moves a file or folder under .trash/<UTC time>-<random>/<path>, keeping its content"; `src/write/writer.attack.test.ts` "PRD-001.R59: deleting a nested folder lands it intact in .trash, same inodes, and removes the source".
- [x] AC-7: `src/view/write-view.test.ts` "PRD-001.R60: an action needs a grant listing it or *, covering every touched path; exclusions win" and "PRD-001.R60: a folder a create or move would make must be inside the same grant; refused, nothing is made"; `src/view/grants.test.ts` "PRD-001.R60: allows an action only when a grant lists it or *", "PRD-001.R60: a grant may name the token's email instead of its subject", "PRD-001.R60: several paths need one grant covering all, and any exclusion refuses"; `src/config/config.test.ts` "PRD-001.R60: accepts every action, *, and an email grant" and "PRD-001.R60: a grant names exactly one of subject or email, and only known actions"; `src/auth/access.test.ts` "PRD-001.R60: carries the token's email claim for email grants".
- [x] AC-8: `src/view/write-view.test.ts` "PRD-001.R37: writes keep the read view: hidden segments, types, size bound, links and special files" and "PRD-001.R58: a moved file keeps its media type; a folder move is unaffected"; `src/write/writer.test.ts` "PRD-001.R37: symlinks, hard links and special files at any segment or target are refused, unchanged", "PRD-001.R37: a folder or target on another mount (mnt_id) is refused, unchanged", "PRD-001.R37: reads the mount id from /proc/self/fdinfo"; `src/write/writer.attack.test.ts` "PRD-001.R37: a symlink at every walked segment or at the target refuses every write, nothing changes inside or outside".
- [x] AC-9: `src/view/write-view.test.ts` "PRD-001.R19: every write is audited with path, target, bytes and outcome, never content" and "ADR-002: a committed write whose audit fails is reported committed, flagged; a refused one is an error"; `src/mcp/tools.test.ts` "ADR-002: a committed write whose audit failed says so".
- [x] AC-10: `src/mcp/tools.test.ts` "PRD-001.R17: write tools change data; move and delete are destructive; none is read-only".

Accepted. Test hosts: the full suite passed on Linux (275 passed, 2 skipped); the bind-mount test is skipped there. Footgun for the contributor guide: GNU `mv` with `--update=none-fail --no-copy` is a startup requirement when writes are on.
