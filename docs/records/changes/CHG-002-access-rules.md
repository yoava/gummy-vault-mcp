# CHG-002 — One access-rule mechanism replaces the specific deny features

**Status:** incorporated (2026-12-17)

## Intent

PRD-001 states the P2 deny policy as six specific features (R5, R6, R7,
R46, R56, R12) and authorization as per-identity grants (R30, R60). The
owner directs (2026-12-16) one generic mechanism: for files a selector
picks, state which principals or roles may do which actions. ADR-003
defines it. The specific features become example configurations.

## ADDED requirements

- **PRD-001.R61** — Access rules. Priority: P2.
  - The server shall allow an action on a file only if an allow rule
    matching the file grants it to the caller, every limit rule matching
    the file keeps it for the caller, and no deny rule matching the file
    names it for the caller.
  - The server shall evaluate rules without regard to their order.
  - WHEN a caller is named by no entry of a matching limit, the server
    shall deny every action that limit governs.
  - The server shall let a rule name principals and roles; a role lists
    principals.
- **PRD-001.R62** — Selectors. Priority: P2.
  - The server shall pick files by path glob, final name, frontmatter
    property, tag (frontmatter `tags` and inline `#tag`), git-crypt
    coverage or header, and extension, combined with all, any and not.
  - The server shall accept a rule's selector written inline in the rule
    or as the name of a selector defined once and reused.
  - The server shall compare paths and names after NFC normalization; a
    limit shall match the exact or the case-folded form; an emoji shall
    match with or without a following variation selector.
  - IF a selector's fact cannot be evaluated for a file, THEN the server
    shall treat every limit using it as matching and every allow using it
    as not matching.
  - IF a rule uses git-crypt coverage and the coverage probe fails at
    startup, THEN the server shall refuse to start.
- **PRD-001.R63** — No write sheds a restriction. Priority: P2.
  - WHEN a write would make a limit that matches the file stop matching
    it, the server shall refuse the write.
- **PRD-001.R64** — Explain and diff. Priority: P2.
  - The server shall provide local commands that name the rules deciding
    a caller's action on a path, and that list every widening between two
    configurations.
  - WHEN a reloaded configuration widens access, the server shall load it
    only if it carries the acknowledgement `diff` printed for it.

## MODIFIED requirements

- **PRD-001.R5** — Name rules. Priority: P2.
  - Before: name patterns deny every matching file.
  - After: the server shall ship with no name rules; an operator states
    them as limits over `name` or `path` selectors (R61, R62).
  - Reason: one mechanism, with actions per principal.
- **PRD-001.R6** — Git-crypt files. Priority: P2.
  - Before: deny every git-crypt file.
  - After: the server shall never serve, search or edit content that
    starts with the git-crypt header; the example configuration shall
    limit git-crypt-covered files to no actions, and an operator may keep
    `list` or more.
  - Reason: the owner wants git-crypt as a selector; ciphertext stays
    unservable.
- **PRD-001.R7** — Frontmatter and tags. Priority: P2.
  - Before: matching notes are denied; unparseable frontmatter denies.
  - After: an operator states them as limits over `property` and `tag`
    selectors; unparseable frontmatter makes those facts unknown (R62).
  - Reason: one mechanism; unknown still fails closed.
- **PRD-001.R46** — Include and exclude patterns. Priority: P2.
  - Before: include and exclude glob lists.
  - After: includes are allow rules and excludes are limits with no
    entries, over `path` selectors; dot segments stay denied (R55).
  - Reason: one mechanism; removes the literal dot-segment include.
- **PRD-001.R56** — Hidden content. Priority: P2.
  - Before: content-hidden and fully hidden pattern lists.
  - After: content-hidden is a limit keeping `list` and `search`;
    fully hidden is a limit with no entries. A name hit needs `list`; a
    content hit or snippet needs `read`.
  - Reason: one mechanism and one action table.
- **PRD-001.R12** — No allow overrides a limit or deny. Priority: P2.
  - Before: a grant never overrides a denial.
  - After: the server shall deny an action a matching limit does not keep
    for the caller or a matching deny names for the caller, whatever allows
    match.
  - Reason: same guarantee in the new vocabulary.
- **PRD-001.R30** — Per-identity grants. Priority: P1.
  - After (P2): grants are allow rules naming principals or roles; a 0.1
    grant configuration still loads, converted at load, with a warning.
  - Reason: roles and migration.

## REMOVED requirements

None.

## Design and migration impact

ADR-003 (supersedes ADR-002's "There are no roles"). `migrate-config`
converts 0.1 grants, proven by equal decisions on the 0.1 suite. README
and `examples/config.example.yaml` gain the example rules. Rollback:
reinstall 0.1 with its old configuration.

## Incorporation

Approval folds these deltas into the canonical PRD in `docs/current/product/`
without renumbering unchanged requirements, and `make close DOC=<this file>`
moves this delta to `docs/records/changes/`, both in the approval commit. An
accepted requirement never lives outside the PRD.
