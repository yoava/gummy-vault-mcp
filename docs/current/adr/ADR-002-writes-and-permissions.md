# ADR-002 — Writes, uploads, moves, deletes and per-action permissions

**Status:** accepted (2026-12-17)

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

CHG-003 adds uploads in 0.2: a client must be able to add an image,
PDF or Office document a note embeds, safe to store (no scripts or
malicious files). MCP tool arguments are JSON, so binary travels as
base64, as `read` already returns attachments (src/mcp/tools.ts:88-118).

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
- Create and update write a hidden temporary file (`.gvm-<random>` and the
  target's extension, named before the policy decides, so git-crypt
  coverage is judged for it too) with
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
- Uploads: `create` takes exactly one of `content` (text) or `bytes`
  (strict standard base64) and writes either through the same path,
  grants, rules and audit; no new tool or action.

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

### D. As A, with uploads through a separate `upload` tool and action

- A grant or rule can allow text creates and refuse every upload with one
  action name.
- Adds a public tool and action name, a row in ADR-003's action table (G10)
  and its own checks of destination, bounds and audit beside `create`'s.

### E. As A, with text-only `create`

- No binary parsing in the server; nothing new to attack.
- The owner's request is not met: attachments reach the vault only outside
  MCP (Obsidian Sync, Git).

## Decision

A with the changes above (Codex review, 2026-12-16): create separate from
edit, revisions required and returned, `mnt_id` check,
no-replace moves through coreutils, a per-call trash folder, folder
`fsync`. Over B: meets the owner's scope today; its residual risks need a
local writer racing inside one system call and leave the lost version in
Sync's history. Over C: small typed tools are called reliably and keep
permissions per operation; delete stays reversible.

Uploads, A over D (owner decision W20 A, 2026-12-17): the only contract
change is an optional field (src/mcp/tools.ts:176), so a client sending
`content` sees no change and every grant, rule and the action table apply
as they are; D's split is already expressible, since `allow` selectors may
use `extension` (ADR-003) and `uploadTypes: []` turns uploads off
(src/config/config.ts:163). Over E: meets the owner's request (CHG-003
Intent) and matches `read`, which returns attachments as base64.

An upload is accepted only for an extension on the built-in safe-type
allowlist (`UPLOAD_TYPES`, src/upload/types.ts:66) that `types` maps to
one of its media types and, when set, `uploadTypes` names; configuration
can only narrow it, and an `uploadTypes` entry outside it refuses the
start. A never-written list (scripts, executables, archives, macro-enabled
Office and the like) holds for every write route. The decoded bytes must
fit `bounds.uploadBytes` (default 2 MiB) and `bounds.fileBytes`; the
`bounds.requestBytes` default is 3 MiB so a maximal upload's base64
(2,796,204 bytes) and envelope fit. Each upload passes its type's
signature check and, for svg, html, htm, css, Office and PDF, a content
check that refuses, never sanitizes: a heuristic, not antivirus. A 0.1
grant-format configuration gets no uploads. Audit records the byte count
and media type, never content. The full rule set is PRD-001 R65.

Permissions are per action. A grant lists the actions it allows in
`tools`, any of: `list`, `search`, `read`, `create`, `edit`, `move` and
`delete`; `"*"` allows all. From P2, ADR-003 adds roles and access rules.

A grant names its identity by `subject` or by `email`: the token's
`email` claim, which Cloudflare Access sets from the verified sign-in.
One grant's paths must cover every path an operation touches (both ends
of a move, every descendant of a folder), exclusions winning as for reads.
Writes keep the read view: no hidden segment, allowlisted types, the file
size bound, regular files with one link, segments of at most 255 UTF-8
bytes and paths of at most 32 segments. Every path a write makes or moves
(each entry of a moved folder, a delete's `.trash/` path) keeps its
absolute form with `/.gitattributes` appended within 4095 bytes; a path a
create or move makes also keeps room for the 33 bytes a delete puts before
it, so it stays deletable. Until the policy has allowed a write (for an
edit, judged its file), any failure but a limit answers as a missing
path, and past `bounds.searchFiles` entries a folder move or delete
answers not found, so neither tells what lies at a hidden path. Writes
are off unless `writes: true` (R33). Every write is audited with path,
move target, bytes and outcome, never content; a write that committed but
failed to audit is reported to the caller as committed, with the audit
failure flagged.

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
`link` and `unlink` and before audit leaves the stated state. Uploads:
`src/upload/` (one job: decide whether bytes are safe to store), tested by
`src/upload/*.test.ts` and `src/e2e.uploads.test.ts`.

## Consequences

- Easier: editing notes and attaching the images and documents they embed
  from any connector; undo a delete from `.trash/`.
- Harder: Linux-only tests for every write; GNU coreutils 9.5 or later on
  the host (startup checks `mv --update=none-fail`); in-house Office and
  PDF parsers to keep current with formats, with no new dependency.
- Locked in: tool and action names, the revision field and `create`'s
  `bytes` field are public contract.
- Open: `openat2`/`renameat2` helper closes the residual risks (P2);
  per-connection permissions; upload check gaps (plan backlog, content
  type check).
