---
status: planned
release: r02-access-rules
number: 003
size: L
prd: PRD-001.R5, R6, R7, R10, R11, R12, R30, R46, R51, R56, R61, R62, R63, R64
---

# TASK-003 — Access rules: allow, limit and deny over selectors

## Spec

Implement ADR-003: principals, roles, selectors (inline or named), and
unordered `allow`, `limit` and `deny` rules replacing 0.1 grants, with the
local `explain`, `audit` and `diff` commands and a startup `ack` for
widening changes. A 0.1 grant configuration still loads (R30).

- AC-1: The ADR-003 owner fixture decides as its table says for every
  (principal, action, file) cell, with the deciding rule ids (R61, G9).
- AC-2: R5, R6, R7, R46 and R56 cases pass as configurations: name and path
  rules with NFC, case folding and emoji variation selectors; git-crypt by
  attribute and by header; frontmatter properties typed; frontmatter and
  inline tags; include and exclude; content hidden but listed (R62).
- AC-3: Reordering rules never changes a decision (property test over
  random rule sets).
- AC-4: No allow lifts a limit or deny (R12); a caller named by no entry of
  a matching limit keeps nothing; several entries naming one caller keep
  their intersection (R61).
- AC-5: An unknown fact (unparseable frontmatter, duplicate key, size
  bound, failed coverage probe) matches every limit and deny and no allow;
  a rule using `gitCrypt` with a failed probe refuses start (R62, R9).
- AC-6: A content selector or `not` inside an allow refuses to load; an
  unknown key, action, principal, role or selector name refuses to load,
  naming every problem (G8, R9).
- AC-7: Ciphertext is never served, searched or edited, whatever the rules
  (R6).
- AC-8: Listing, search, counts, cursors and errors reveal nothing about a
  file the caller lacks `list` on; a name hit needs `list`, a content hit
  or snippet needs `read`; paired vaults differing only in hidden files
  give identical responses (R10, R11, R51, R56).
- AC-9: A create, edit or move that would make a matching limit or deny
  stop matching is refused; edit is checked on the bytes before and after;
  move on both ends of every descendant (R63, G7).
- AC-10: `explain` prints the decision, rule ids and each fact's value;
  `audit --as` counts files per action and per restriction; `diff` lists
  every structural widening of ADR-003; each widening kind has a seeded
  test (R64).
- AC-11: A started configuration that widens the last accepted one starts
  only with the matching `ack` (R64).
- AC-12: Every 0.1 test passes on a converted 0.1 configuration, and
  `migrate-config` output decides the same as the 0.1 grants on the 0.1
  suite (R30).
- AC-13: Warm list and search over a 10k-note fixture with property
  selectors stay under 1 s at p95 on Linux; the numbers are recorded.
- AC-14: Every denial in the audit log carries the deciding rule ids.

## Scope

Expected files:

- New: `src/policy/facts.ts` (compute and cache one file's facts),
  `src/policy/selectors.ts` (parse and match selectors),
  `src/policy/rules.ts` (load, validate, evaluate rules),
  `src/policy/explain.ts` (explain, audit, diff), each with tests;
  `src/policy/acceptance.test.ts` (shared suite); `bench/` fixture builder.
- Changed: `src/config/config.ts` (schema), `src/view/caller-view.ts`,
  `src/view/write-view.ts`, `src/view/tools.ts` (decisions through rules),
  `src/view/grants.ts` (becomes the 0.1 converter or is removed),
  `src/cli.ts`, `src/wiring.ts`, `src/contracts.ts`, `examples/`, README,
  `docs/current/runbooks/` deploy page.

Negative scope: no link scrubbing (R8) or attachment visibility (R49); no
`openat2` helper; no new transport or identity provider; no config hot
reload (the server reads config at start; `ack` compares with the last
accepted config recorded in the state folder); no new dependency.

## Plan

Reuse: `yaml` for frontmatter (already screened), `ignore` for path globs
with the 0.1 folding and pattern checks (`src/view/grants.ts` 82-126), the
resolver for every byte read, `src/view/fold.ts` for case folding. Git
coverage: one batched `git check-attr -z --stdin filter` per invalidation
with `GIT_CONFIG_NOSYSTEM=1` and an empty global config.

Evidence first: AC-1 to AC-6 land as the shared acceptance suite against
the rules module before views change; AC-8 and AC-9 tests precede their
view changes.

Verification: `make verify` once per final tree; the benchmark on Linux
(AC-13); Codex review per slice; independent attack tests on S3.

Risks: frontmatter parsing on every listed file (the cache answers it;
AC-13 proves it); a leak through counts or cursors (AC-8 paired vaults);
`git` behavior differing by version (pin the probe's flags; test with the
deploy host's git).

Rejected: a policy library (ADR-003 options D2, E); content facts on disk
(they hold sensitive properties).

## Slices

| Key | Scope | Status |
| --- | --- | --- |
| S1 facts | `facts.ts`: path, name, extension, typed frontmatter, tags, git-crypt header and coverage, three-valued, stat-validated cache | planned |
| S2 rules | config schema, `selectors.ts`, `rules.ts`, 0.1 conversion, acceptance suite AC-1 to AC-7, AC-12 | planned |
| S3 views | list, search, read and writes through rules; action table; before/after write check; audit rule ids; AC-8, AC-9, AC-14 | planned |
| S4 commands | `explain`, `audit`, `diff`, `migrate-config`, start `ack`; AC-10, AC-11 | planned |
| S5 ship | 10k benchmark AC-13, README and example config, deploy-host config conversion | planned |

S1 and S2 can run in parallel; S3 needs both; S4 needs S2; S5 last.

## Run log

## Independent review

Pending

## Outcome

Pending
