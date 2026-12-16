# CHG-001 — Writes, moves, deletes and per-action permissions in 0.1

**Status:** incorporated (2026-12-16)

## Intent

The owner wants to edit the vault from connectors in release 0.1, with
delete, move and rename, each allowed per identity and action (owner decision,
2026-12-16). PRD-001 has writes in P3, excludes delete and move as a
non-goal, and marks every tool read-only. This change moves writes to P1,
replaces the non-goal with a reversible delete and a non-overwriting move,
and adds per-action permissions. The post-write command (R39) stays P3. Design: ADR-002.

## ADDED requirements

- **PRD-001.R57** — Edit. Priority: P1.
  - WHEN a caller replaces one exact string that occurs once in a servable
    text file, with the revision identifier it read, the server shall
    replace that occurrence atomically.
  - IF the string occurs zero times or more than once, or the revision
    differs, THEN the server shall refuse and leave the file unchanged.
- **PRD-001.R58** — Move and rename. Priority: P1.
  - WHEN a caller moves a servable file or folder to a servable path where
    nothing exists, the server shall move it.
  - IF anything exists at the target path, THEN the server shall refuse
    without changing either path.
- **PRD-001.R59** — Delete to trash. Priority: P1.
  - WHEN a caller deletes a servable file or folder, the server shall move
    it into the vault's `.trash/` folder, keeping its path there, and never
    remove its content.
- **PRD-001.R60** — Per-action permissions. Priority: P1.
  - WHEN an identity calls a tool, the server shall allow it only if the
    identity's grant lists that action (list, search, read, create, edit,
    move, delete) or `*`; `edit` covers replace (R36), passage edit (R57)
    and append (R35), and `move` covers rename.
  - The server shall let a grant name its identity by the token's
    verified `email` claim instead of its subject.
  - WHEN an operation touches several paths, the server shall allow it only
    if the grant's path patterns cover every one: both ends of a move, and a folder and everything under it.

## MODIFIED requirements

- **PRD-001.R17** — MCP surface.
  - Before: The server shall offer list, search and read as MCP tools
    marked read-only, and no resources, resource templates or
    subscriptions.
  - After: The server shall offer list, search and read marked read-only,
    and the write tools marked as changing data and, for move and delete,
    destructive; and no resources, resource templates or subscriptions.
  - Reason: writes join 0.1.
- **PRD-001.R33, R34, R35, R36, R37** — Writes off by default, create,
  append, replace with revision check, writes keep the policy.
  - Before: Priority P3.
  - After: Priority P1; text unchanged.
  - Reason: owner wants editing in 0.1. R37 holds trivially until the deny
    policy lands in P2. Each write returns the file's new revision, and
    append requires the revision the caller holds.
- **PRD-001.R38** — No delete or move.
  - Before: The server shall offer no tool that deletes, moves or renames a
    file.
  - After: **Delete and move are reversible.** The server shall offer no
    tool that removes file content or moves onto an existing path; delete
    and move follow R58 and R59, and replace follows R36.
  - Reason: owner wants delete, move and rename; trash and no-overwrite
    keep a mistaken call undoable.
- Priorities section.
  - Before: P1 lists read tools; P3 lists writes; "0.1 ships P1,
    read-only".
  - After: P1 adds writes, rename, move, delete to trash and per-action permissions; P3 keeps the
    post-write command, the authorization server, admin UI and packaging;
    "0.1 ships P1 over HTTP behind Cloudflare Access".
- Non-goals.
  - Before: "Delete, move or rename tools: a mistaken agent call cannot
    destroy or hide notes."
  - After: "Removing file content or overwriting a path: delete goes to the
    trash and move never overwrites, so a mistaken call is undoable."

## REMOVED requirements

None.

## Design and migration impact

ADR-002 (writes, per-action permissions). Config gains `writes:` (default
false); grants keep `tools:`, now with the
write actions and `"*"`; existing grants keep working. Rollback: set
`writes: false`. README and the example config document the write tools,
the revision field, `.trash/`, and that a refused create reveals that a
name exists (R34).

## Incorporation

Approval folds these deltas into the canonical PRD in `docs/current/product/`
without renumbering unchanged requirements, and `make close DOC=<this file>`
moves this delta to `docs/records/changes/`, both in the approval commit. An
accepted requirement never lives outside the PRD.
