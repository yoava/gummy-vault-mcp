# ADR-002 — Writes, moves, deletes and per-action permissions in 0.1

**Status:** accepted (2026-12-16)

## Context

CHG-001 moves writes into 0.1 and widens them: create, replace, edit,
append, move (also rename) and delete, for files and folders, each allowed
per identity. The server runs as the vault owner's user on a Linux host;
on the deploy host the vault is a Git repository that a timer commits, and
Obsidian Sync writes into it concurrently. Reads stay on ADR-001's
descriptor-anchored resolver. Node 26 has no `openat`, `renameat2` or
`linkat`; Linux resolves `/proc/self/fd/<dirfd>/<name>` relative to the
open directory, and `link`, `rename` and `unlink` act on a final symlink
entry without following it (link(2), rename(2)). GNU coreutils 9.7 `mv
--update=none-fail -T` refuses an existing target and exits 1 (checked on
the deploy host); it does so with `renameat2(RENAME_NOREPLACE)` (inferred
from coreutils' `renameatu`; to confirm with strace in the test suite).

## Options considered

### A. Fine-grained tools, anchored writes, no-replace moves, trash for delete (recommended, with changes)

- Tools, each its own permission: `create` (new file only), `edit` (one
  of: replace the whole content, replace one exact unique passage, or
  append), `move` (file or folder, to a new name or folder; covers
  rename) and `delete` (file or folder, into the trash). `read` and every
  write return a revision: SHA-256 of the file's bytes; `edit` requires
  the revision the caller holds.
- Every write opens the parent folders through the resolver's walk and
  names targets as `/proc/self/fd/<dirfd>/<name>`; every opened folder's
  `mnt_id` (from `/proc/self/fdinfo`) must equal the root's, so a bind
  mount inside the vault is refused.
- Create and update write a hidden temporary file (`.gvm-<random>`) with
  `O_CREAT|O_EXCL|O_NOFOLLOW` in the target folder, `fsync` it, then
  publish: create with `link` (fails if the name exists) and unlink the
  temporary name; update re-reads the target's revision through the
  resolver immediately before `rename` over it. The folder is `fsync`ed.
- Move and delete run `mv --no-copy --update=none-fail -T` with the source and
  target folders passed as inherited descriptors (`/proc/self/fd/3/<a>`,
  `/proc/self/fd/4/<b>`), so the rename never overwrites and no path is
  resolved from the root again. Delete moves to
  `.trash/<UTC time>-<random>/<path>`, a folder created per call with
  `mkdir` (fails if it exists); `.trash/` is hidden, so never served.
- A folder move or delete first walks the folder; every descendant must be
  servable and inside the grant, else the call is refused.
- Just before each commit (`link`, `rename`, `mv`), every held folder is
  re-verified to still resolve to its path under the root on the root's
  mount, and a move or delete source to be the inode inspected; any
  mismatch refuses. `--no-copy` keeps `mv` from falling back to copy and
  remove.
- Residual risks, all needing another local writer inside the vault
  racing within one system call: an update can overwrite a change made
  between the revision re-check and the rename (the overwritten version
  stays in Sync's history and, once committed, in Git); a folder moved
  between the re-verification and the commit receives the write at its new
  place; a descendant created after a folder walk moves with its folder
  unchecked. A crash between `link` and `unlink` leaves the new file with
  two links, which the resolver then denies until the hidden temporary
  name is removed.

### B. Create-only today; update, move and delete with a native helper in P2

- Codex's recommendation: create in a folder of stable ancestry; updates
  wait for `openat2`, `renameat2` with `RENAME_EXCHANGE` and writer
  coordination.
- Closes every residual risk of A by not offering the operation; the
  owner's request (edit, move, delete today) is not met.

### C. One `patch` tool with a unified diff, unlink for delete

- One tool and permission; models produce malformed diffs often
  (inferred); delete is irreversible outside Git; one permission cannot
  separate edit from delete.

## Decision

A with the changes above (Codex review, 2026-12-16): create separate from
edit, revisions required and returned, `mnt_id` check,
no-replace moves through coreutils, a per-call trash folder, folder
`fsync`. Over B: meets the owner's scope today; its residual risks need a
local writer racing inside one system call and leave the lost version in
Sync's history. Over C: small typed tools are called reliably and keep
permissions per operation; delete stays reversible.

Permissions are per action. A grant lists the actions it allows in
`tools`, any of: `list`, `search`, `read`, `create`, `edit`, `move` and
`delete`; `"*"` allows all. From P2, ADR-003 adds roles and access rules.

A grant names its identity by `subject` or by `email`: the token's
`email` claim, which Cloudflare Access sets from the verified sign-in.
One grant's paths must cover every path an operation touches (both ends
of a move, every descendant of a folder), exclusions winning as for reads.
Writes keep the read view: no hidden segment, allowlisted types, the file
size bound, regular files with one link. Writes are off unless
`writes: true` (R33). Every write is audited with path, move target, bytes
and outcome, never content; a write that committed but failed to audit is
reported to the caller as committed, with the audit failure flagged.

Per connection and choice at sign-in, later: Cloudflare Access's consent
page offers no scope choice and its token names the user, not the
connector (inferred; to verify from a live token's claim names). Either one
Access application and hostname per permission set, mapped by the token's
audience, or the built-in authorization server (PRD-001.R40) with a
permission picker.

New code: `src/write/` (one job: change the vault through held folder
descriptors), grant and policy checks in `src/view/`, registration in
`src/mcp/`. Tests on Linux: symlink, hard link, bind mount and special
file at any segment or target refused; create never overwrites; stale
revision refused, file unchanged; move never overwrites, files and
folders; delete lands in `.trash/`; grants checked at both ends and on
descendants; writes off offers no write tool; injected failure between
`link` and `unlink` and before audit leaves the stated state.

## Consequences

- Easier: editing notes from any connector; undo a delete from `.trash/`.
- Harder: Linux-only tests for every write; GNU coreutils 9.5 or later on
  the host (startup checks `mv --update=none-fail`).
- Locked in: tool and action names and the revision field are public
  contract.
- Open: `openat2`/`renameat2` helper closes the residual risks (P2);
  per-connection permissions.
