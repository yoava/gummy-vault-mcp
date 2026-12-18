---
status: closed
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
- AC-13: Over a 10k-note fixture with property selectors, on Linux, at
  p95: warm list and a search that stops at its hit limit stay under 1 s,
  a search that scans every note under 5 s (owner W21, 2026-12-17); the
  numbers are recorded.
- AC-14: Every denial in the audit log carries the deciding rule ids
  (`auditLine` keeps them; `src/audit/file-audit.ts` 98-112).
- AC-15: Load warns when one caller matches several entries of one limit
  and when a 0.1 grant configuration is converted (ADR-003, R30).
- AC-16: Notes without frontmatter and non-Markdown files have
  known-empty properties; `not unknown` is unknown; an allow must match
  the exact and the folded path, a limit or deny either; a nested or
  cyclic named selector is resolved or refused at load.
- AC-17: Built-ins hold under any rules: dot segments, types outside
  `types`, `.trash/`.
- AC-18: Writes need `list` on every touched path; edit also needs
  `read`; delete is checked on the source tree; a folder lists only with a
  listable descendant (R13).
- AC-19: Facts are revalidated by device, inode, size, mtime and ctime
  before reuse; a `.gitattributes` or `$GIT_DIR/info/attributes` change
  invalidates coverage; the cache is bounded.
- AC-20: A start that does not widen needs no `ack`; without `stateDir`,
  start warns that widening checks are off and accepts `--prev-config`.

## Scope

Expected files:

- New: `src/policy/facts.ts` (compute and cache one file's facts),
  `src/policy/tags.ts` (the shared tag shape),
  `src/policy/selectors.ts` (parse and match selectors),
  `src/policy/rules.ts` (load, validate, evaluate rules),
  `src/policy/explain.ts` (explain, audit, diff), each with tests;
  `src/policy/acceptance.test.ts` (shared suite); `bench/` fixture builder.
- Changed: `src/config/config.ts` (schema), `src/view/caller-view.ts`,
  `src/view/write-view.ts`, `src/view/tools.ts` (decisions through rules),
  `src/view/grants.ts` (becomes the 0.1 converter or is removed),
  `src/server.ts` and `src/http/handler.ts` (the 403 check uses rules),
  `src/audit/file-audit.ts` (rule ids), `src/dryrun/dryrun.ts`,
  `src/write/writer.ts` (content facts inside the edit callback),
  `src/cli.ts`, `src/wiring.ts`, `src/contracts.ts`, `examples/`, README,
  `docs/current/runbooks/` deploy page.

Negative scope: no link scrubbing (R8) or attachment visibility (R49); no
`openat2` helper; no new transport or identity provider; no config hot
reload; no new dependency. `ack` compares with the last accepted config,
kept in an optional `stateDir` outside `root` (or `--prev-config`).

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

Edits: path facts, git-crypt coverage included, are computed before the
write; inside `writer.update`'s synchronous callback only content facts of
the before and after bytes are parsed, so no async work runs there
(`src/write/writer.ts` 209-213). Moves check held entries, not paths
reopened by name.

Search: name hits for files with `list` and `search` but not `read`; a
hidden file adds nothing to counts or limits (`src/view/caller-view.ts`
142-165).

Risks: frontmatter parsing on every listed file (the cache answers it;
AC-13 proves it); a leak through counts or cursors (AC-8 paired vaults);
`git` behavior differing by version (pin the probe's flags; test with the
deploy host's git).

Rejected: a policy library (ADR-003 options D2, E); content facts on disk
(they hold sensitive properties).

## Slices

| Key | Scope | Status |
| --- | --- | --- |
| S1 facts | `facts.ts`, fact and decision types in `contracts.ts`; AC-16 (facts part), AC-19 | landed |
| S2a rules | `selectors.ts`, `rules.ts`; AC-1 to AC-6, AC-15 (limits), AC-16 | landed |
| S2b config | `config.ts` schema, 0.1 converter, `stateDir`; AC-12, AC-15 (conversion) | landed |
| S3a reads | `caller-view.ts`, `tools.ts`, `server.ts`, `handler.ts`, `file-audit.ts`, `dryrun.ts`; AC-7, AC-8, AC-14, AC-17 | landed, fixed (review 3, V1, V2) |
| S3b writes | `write-view.ts`, `writer.ts`; AC-9, AC-18 | landed, fixed (review 3, V1, V2) |
| S4a diff | `diff`, `migrate-config`, start `ack`; AC-11, AC-20 | landed |
| S4b explain | `explain`, `audit` (`policy/explain.ts`); AC-10 | landed |
| S5a bench | `bench/`, AC-13 measurement | landed; AC-13 met at the 5 s full-scan target (W21) |
| S5b speed | batched facts and bounded concurrent opens in list and search; AC-13 | landed |
| S5c ship | README and example config, deploy-host config, runbook upgrade steps | landed; deploy host converted and running |

S1 and S2a run in parallel; S2b after S2a; S3a and S3b after S1, S2a and
S2b; S4a and S4b after S2b; S5a after S3; S5b after the S3 fix round; S5c
last.

## Run log

- Plan review: Codex could not run (workspace spend cap); Gemini reviewed
  instead (`gemini-plan.md` in the session workspace): six missing
  criteria groups, S2 and S3 over 500 lines, five missed integration
  points, `ack` without a state folder. All folded in above.
- S1 and S2a landed (a5021f0, 54e2dc8); 444 Linux tests pass. The
  automated security review found four fail-open paths in facts; fixed in
  e3b7a2f.
- Other-family review is unavailable: Codex at its spend cap, Gemini
  quota until about 2026-12-23, Grok at its free limit. Recorded as
  missing; the merge to main waits for one or the owner's yes.
- Independent Claude review of S1 and S2a: 14 findings
  (`review-s1-s2a.md` in the session workspace), all accepted with the
  coordinator's decisions in the fix-round brief; fixed in 2aa67d8 and
  9546594.
- Independent Claude review of S2b and S4a: 7 findings
  (`review-s2b-s4a.md`); F1 to F6 fixed in 5e227b2; F7 (names differing
  only by U+FE0F or normalization are one name) accepted and documented.
- S3 decisions: 0.1 write grants lacking `list` (or `read` for edit)
  convert narrower under G10 and the load warns per grant (053a3f3), an
  accepted difference from AC-12, since converting wider would show names
  0.1 hid; an edit that would hide a note from its own author is refused
  (R63 read conservatively); a file swapped inside a moved folder is not
  detected, as in 0.1 (known limitation).
- Independent Claude review of S3a and S3b: 7 findings (`review-s3.md`).
  F1 (high): edit compared the revision before the access check, so a
  hidden note answered "conflict" and confirmed guessed content. F1 to F6
  in a fix round; F7 (writes reveal hidden names beyond R34) is owner
  decision W18, proceeding on "document, no behavior change".
- S5a benchmark (de2ac33, `TASK-003-bench.md`): AC-13 fails; warm list
  p95 1.8 to 3.0 s, full-scan search p95 9.5 s at 10,000 notes. Causes
  and a fix are recorded there; S5b implements it after the S3 fix
  round, which already batches search facts (F4).
- Review of the S3 fix round: F1, F4, F5 fixed; F2 fixed (Linux-only
  test); V1 (overlong paths) and V2 (path-hidden folders answering the
  file limit) fixed in S5b (d4141b3).
- S5b (d4141b3, 30ec62f, cd65fae): warm list 0.5 s and early-stopping
  search 0.3 s p95 meet AC-13; a full-scan search is 2.9 to 3.6 s, CPU
  bound (owner decision W21). Folder moves and deletes judge per file, so
  folders over 64 MiB move again.
- W21 (owner, 2026-12-17): "W21 A now, optimize later": full-scan search
  target 5 s; the two exact speedups go to plan backlog item 7.
- Review of S5b: N1 (high) quadratic frontmatter parsing stalled the
  server; fixed by treating frontmatter over 64 KiB as unknown. N2 (low)
  prefetch may hold up to 16 opened files beyond the 64 MiB batch cap
  (about 384 MiB per call at the default fileBytes): accepted, impact 3 x
  probability 1 = 3 (needs a caller with create planting large files);
  closes with plan backlog item 6 (request concurrency limit).
- Codex release review, agent A fixes (r02-codex-a):
  - F1: a move that gives its caller an action it lacked is refused (G7 reworded). f733a80
  - F2: a configuration file inside the root refuses the start. 545bd70
  - F3: glob matchers are rebuilt every 4096 tests; content facts get a 256 MiB budget. a881099, 98f17fe
  - F4: "no repository" coverage is rechecked against .git and .gitattributes keys. 98f17fe
  - F5: a YAML merge key makes properties and tags unknown. 3584662
  - F10: a lone surrogate in a path is refused. ecde658
  - F13: the accepted state is recorded only after the server listens. 57aa580
  - F14: search finds attachments by name. f31e555
  - F15: built-in restrictions decide a read before the rules. f31e555
  - F19: non-UTF-8 ciphertext stays listable. f31e555
  - F20: explain refuses writes when writes are off, and a create on an existing file. 72aefdf
  - F21: named selectors are memoized, depth and size are bounded, and diff indexes principals. a881099
  - F22: a restriction's "?" covers "İ". a881099
  - F23: non-finite property values are refused. a881099
  - F24: normalized glob forms are validated. a881099
  - F25: raised bounds and added origins are widenings. 16fb3a1
  - F26: a 0.1 file keeps uploads off, and cross-grant moves are warned about. 6df8b7c
  - F27: the frontmatter cap counts UTF-8 bytes. 3584662
  - F28: attribute tracking and .gitattributes reads are bounded; cancellation is still open. 98f17fe
- Review of fix A, fix round A2 (r02-fix-a2):
  - R1 (high): glob matcher caches are bounded at 1 MiB of estimated bytes, not 4096 tests. 7d58cbb
  - R2: a move may gain create at its target (G7 reworded). 6eecce9
  - R3: raised responseBytes and requestBytes are widenings. 4ae4ba0
  - R4b: a --prev-config file inside the root is refused. 5544a1c
  - R4a: case-insensitive Linux mounts go to plan backlog item 1, unfixed.
  - R5: a name-only search hit's bytes count toward searchBytes. a72f15d
    Skipping its open would show files the vault refuses; plan backlog item 7.
- Codex final recheck, agent A3 fixes (r02-fix-a3):
  - A1: an alias or non-scalar frontmatter key at any depth makes properties and tags unknown. a43c801
  - A2: the configuration and --prev-config are read through one handle and that file's identity is placement-checked. c88dcd8
  - A3: the searchBytes size signal from name-only files goes to plan backlog item 7, unfixed: the open is needed for list's UTF-8 check.
  - F7 (partly): namespace-aware Word field lookup goes to plan backlog item 8.
- Codex final recheck 2 (1530cc8..e915a66), round D fixes (r02-fix-d):
  - D3: a move to another extension needs `read` on the file, and its content check runs after every access decision.

## Independent review

Reviewer: Claude (independent reviews per slice and of fix round A); Codex (release review, another model family)
Verdict: accepted

Evidence, in the session workspace: `review-s1-s2a.md`, `review-s2b-s4a.md`,
`review-s3.md`, `review-s3-verify.md`, `review-s5b.md`, Codex `p1.md`,
`p2.md` and `v.md` triaged in `codex-triage.md`, and `review-fix-a.md`.
Every finding is fixed or carries its decision in the run log; the
accepted ones (A1, A3 to A6, A8, F21, F28, R4a, R5, N2) are plan backlog
items. Gemini reviewed the plan.

Not run: another model family's review of fix rounds A and A2 (Codex at
its spend cap, Gemini out of quota until about 2026-12-23, Grok at its
free limit). Claude reviewed round A; round A2 has its fail-first tests
and the targeted gate only. The owner's merge decision covers this gap.

## Outcome

Accepted. Each item checked against `git diff 838d621..HEAD` and the
tests named:

- [x] AC-1: `src/policy/acceptance.test.ts` "ADR-003 AC-1", one case per
  (principal, action, file) cell with its rule ids.
- [x] AC-2: acceptance.test.ts "ADR-003 AC-2": R5 (NFC, folding, emoji
  variation selectors), R6 (attribute and header), R7 (typed properties,
  frontmatter and inline tags), R46, R56.
- [x] AC-3: acceptance.test.ts "ADR-003 AC-3: shuffling random rule sets
  keeps every decision and restriction list".
- [x] AC-4: acceptance.test.ts "ADR-003 AC-4"; tools.test.ts
  "PRD-001.R12".
- [x] AC-5: acceptance.test.ts "ADR-003 AC-5" (unparseable frontmatter,
  duplicate key, size bound, failed probe); a gitCrypt rule sets
  `usesGitCrypt` (rules.test.ts, config.test.ts "AC-15") and
  `src/wiring.ts` `factStore` refuses the start when the probe fails, a
  path no test runs end to end.
- [x] AC-6: acceptance.test.ts "ADR-003 AC-6"; rules.test.ts and
  selectors.test.ts "PRD-001.R9" name every problem; config.test.ts
  "AC-6".
- [x] AC-7: tools.test.ts "ADR-003 AC-7"; dryrun.test.ts; codex F19
  (non-UTF-8 ciphertext stays listable).
- [x] AC-8: tools.test.ts "ADR-003 AC-8 ... paired vaults": list, search,
  counts, cursors, limits and errors byte-identical.
- [x] AC-9: write-view.test.ts "ADR-003 AC-9": edit before and after, move
  at both ends of every descendant, held files only.
- [x] AC-10: explain.test.ts and cli.explain.test.ts "AC-10"; diff.test.ts
  one seeded case per rule widening kind, cli.commands.test.ts one per
  setting kind, bounds and origins (codex F25, fix A2 R3).
- [x] AC-11: cli.commands.test.ts "PRD-001.R64: start warnings and ack
  (AC-11, AC-15, AC-20)".
- [x] AC-12: migrate.test.ts "ADR-003 AC-12" and cli.commands.test.ts
  migrate-config; the 0.1 suites in tools.test.ts and write-view.test.ts
  run on converted grants. Accepted differences: write grants without
  `list` or `read` convert narrower (S3), a move takes `move` on each end
  from any grant (codex F26 warns), and one R60 test dropped a delete the
  move would gain (codex F1).
- [x] AC-13: `docs/records/verification/TASK-003-bench.md`, on Linux at
  p95: warm list 0.5 s, early-stopping search 0.3 s, full scan 2.9 to
  3.6 s, within the owner's 5 s target (W21); view/ahead.test.ts.
- [x] AC-14: file-audit.test.ts and tools.test.ts "ADR-003 AC-14".
- [x] AC-15: acceptance.test.ts "ADR-003 AC-15"; config.test.ts "AC-12
  and AC-15"; cli.commands.test.ts AC-15 cases.
- [x] AC-16: facts.test.ts and acceptance.test.ts "ADR-003 AC-16";
  selectors.test.ts Kleene logic.
- [x] AC-17: tools.test.ts "ADR-003 AC-17".
- [x] AC-18: write-view.test.ts "ADR-003 AC-18"; tools.test.ts
  "PRD-001.R13" and review3 F5 (a folder lists only with a listable
  descendant).
- [x] AC-19: facts.test.ts "ADR-003 AC-19": stat revalidation,
  `.gitattributes` and `$GIT_DIR/info/attributes` invalidation, a cache
  bounded by count and bytes.
- [x] AC-20: cli.commands.test.ts "ADR-003 AC-20".

Follow-ups: an end-to-end test of the start refused by a failed coverage
probe; the write-view and end-to-end suites run on Linux only, so the
release tree's Linux `make verify` belongs to Ship.
