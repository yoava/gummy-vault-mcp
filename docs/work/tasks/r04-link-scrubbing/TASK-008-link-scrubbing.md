---
status: planned
release: r04-link-scrubbing
number: 008
size: L
prd: PRD-001.R8, R49, R10, R36, R45, R51
---

# TASK-008 — Link scrubbing and attachment visibility

## Spec

Plan backlog item 2: denied targets leak through links once access rules
hide files. Governing: PRD-001 R8 and R49, with R9, R10, R11, R14, R36,
R45, R51, R56; ADR-001 (no index), ADR-002 (edit modes), ADR-003 (rules,
fact cache, G10); ADR-005 (proposed, must be accepted first); design
[DES-001](../../design/DES-001-link-scrubbing.md). Owner answers to the
planning questions 1 to 5 apply; the defaults are written here.

- AC-1: Extraction finds, with its span and canonical linkpath, every row
  of DES-001's link table: wikilinks and embeds with heading, block, alias
  and table-escaped `\|`; Markdown links and images with angle-bracket,
  balanced-parenthesis, spaced, percent-, entity- and backslash-encoded
  destinations; reference definitions; HTML `href`, `src`, `srcset`,
  `data`, `poster`, `background`, `xlink:href`; `obsidian://` `file` and
  `path`, and `file:` URLs; quoted frontmatter wikilinks; each also inside
  a code fence, code span, `%%` comment and HTML comment. External
  schemes are not links. Test: `src/links/extract.test.ts`, one case per
  row named `PRD-001.R8`, plus a property test that every `[[`...`]]` in
  random text lies inside a span.
- AC-2: `matches` holds for the relative, vault-absolute and shortest-path
  rules, with and without `.md`, exact or case-folded, after NFC, and
  never for a path climbing above the root; the `getFirstLinkpathDest`
  example from DES-001 holds. Test: `src/links/match.test.ts`.
- AC-3: `read` of a Markdown note replaces each link whose target is
  denied, missing, excluded, of a type outside the allowlist, in a dot
  folder or outside the caller's allows with `{unavailable link}` plus the
  span's line breaks, display text included, and keeps every link a file
  the caller may list matches byte for byte; a link with a heading or
  block subpath also needs `read` on the target. Test:
  `src/view/tools.test.ts`, `PRD-001.R8` cases.
- AC-4: Paired vaults differing only in denied link targets give
  byte-identical `read`, `search` (hits, snippets, line numbers, counts,
  limit answers) and revisions for the linking note. Test:
  `src/view/tools.test.ts`, `PRD-001.R45` and `R51`.
- AC-5: `search` matches the served text: a query for a scrubbed name
  finds nothing in the linking note, a query for the fixed text finds it.
  Test: `src/view/tools.test.ts`, `PRD-001.R14`.
- AC-6: Canvas files: `file` and `background` values, links in text
  nodes and vault URLs in link nodes are scrubbed in place; a canvas with
  a duplicate key, or whose `yaml` parse differs from `JSON.parse`, is
  unavailable. Test: `src/links/extract.test.ts` and
  `src/view/tools.test.ts`, `PRD-001.R49` and `R9`.
- AC-7: `revision` is the SHA-256 of the served bytes: unchanged for a
  file with nothing scrubbed, equal across the paired vaults of AC-4 for
  one with a scrubbed span. Test: `src/view/tools.test.ts`, `PRD-001.R36`.
- AC-8: `edit` with `old` counts occurrences in the served text, refuses
  one overlapping a scrubbed span, and leaves hidden links on disk intact;
  `old` equal to a scrubbed name answers "old text not found" in both
  paired vaults; whole `content` replace of a file with a scrubbed span is
  refused; `append` keeps hidden links; a canvas with a scrubbed span
  refuses every mode; a concurrent change between the view and the commit
  answers a conflict. Test: `src/view/write-view.test.ts`, `PRD-001.R36`
  and `R57`.
- AC-9: Configuration accepts `attachments` (gitignore globs, validated
  like `path` selectors), absent meaning off; `diff` reports a removed or
  narrowed glob as a widening that needs the `ack`. Test:
  `src/config/config.test.ts`, `src/policy/diff.test.ts`, `PRD-001.R64`.
- AC-10: With `attachments` set, a file under an attachment folder is
  listed, found by name, read, written or kept as a link target only when
  the rules allow it and a Markdown note outside every attachment folder
  that the caller may read holds a link matching it; a note inside an
  attachment folder, or a canvas, never counts; paired vaults differing
  only in unlinked attachments give identical `list`, `search` and `read`
  answers. Test: `src/view/tools.test.ts`, `src/view/write-view.test.ts`,
  `PRD-001.R49`.
- AC-11: Linkpaths are cached per path in the `FactStore`, reused while
  the stat is unchanged, re-extracted when it changes, bounded by entries
  and bytes, kept across a rules reload; no availability survives a
  request. Test: `src/policy/facts.test.ts`, `PRD-001.R11`.
- AC-12: Each candidate file's availability is decided at most once per
  request, and resolution work stays linear in files plus links (a test
  counts decisions); a facts failure scrubs rather than fails. Bench at
  10,000 notes records warm `read` of a 50-link note (target p95 under
  1 s) and a list of an attachment folder (recorded, no target). Test:
  `src/view/tools.test.ts`, `PRD-001.R52` and `R9`; evidence in
  `docs/records/verification/TASK-008-bench.md`.
- AC-13: No error message, audit record or response field names a link
  target; the audit `bytes` is the served size; `explain` and `audit --as`
  show the attachment condition and the linking note for the operator.
  Test: `src/view/tools.test.ts` (`PRD-001.R19`, `R20`),
  `src/policy/explain.test.ts` (`PRD-001.R64`).
- AC-14: `src/links/` imports nothing from `policy`, `view`, `resolver`
  or `fs`. Test: an import-boundary test in `src/links/`.
- AC-15: README states what is scrubbed, the fixed text, the revision
  rule, the edit refusals, the residuals of DES-001's leak table and the
  answer to owner question 1; the read and edit tool descriptions name the
  fixed text; the example configuration documents `attachments`; PRD-001
  R64 and ADR-003's `diff` list name the new widening; plan backlog item 2
  is removed. Check: `make docs` and review of the diff.

## Scope

Expected files: `src/links/extract.ts`, `src/links/match.ts` and their
tests (new); `src/view/links.ts` (new, the caller's served view);
`src/view/caller-view.ts`, `src/view/write-view.ts`, `src/view/tools.ts`,
`src/view/access.ts`, `src/policy/facts.ts`, `src/policy/diff.ts`,
`src/policy/explain.ts`, `src/config/config.ts`, `src/contracts.ts`,
`src/mcp/tools.ts`, `src/wiring.ts`, their tests; `bench/`;
`examples/config.example.yaml`; `README.md`;
`docs/current/product/PRD-001-gummy-vault-mcp.md` (R64);
`docs/current/adr/ADR-003-access-rules.md` (`diff` list);
`docs/current/plan.md`; `docs/records/verification/TASK-008-bench.md`.

Negative scope: no new dependency; no persistent index or file watcher;
no scrubbing of `.txt`, `.json` other than canvas, svg, html, PDF or Office
files; no transclusion of embeds; no link rewriting on move; no change to
`dry-run` output, search ranking or the writer's commit protocol
(`src/write/writer.ts` stays unchanged); no stat-only resolver probe
(plan backlog item 7).

## Plan

ADR-005 and DES-001 accepted first. Evidence first per slice: the
paired-vault tests of AC-4 and AC-10 fail before the slice that closes
them. Reuse: `fold` and `parseRel` (`src/view/`), `FactStore`'s LRU and
stat check, `HeldBatch` and `InOrder` for batched facts, `ignore` for the
`attachments` globs, `yaml` for canvas parsing, `revisionOf` for hashes.
The writer keeps its revision check: `edit` passes it the SHA-256 of the
disk bytes it read after checking the caller's served revision.
Verification per slice: `make test` on the touched suites, then
`make verify` once on the final tree; review by another model family per
slice (risk: security-sensitive). Rejected alternatives: ADR-005 B and C.

## Slices

| Key | Scope | Status |
| --- | --- | --- |
| S1 links | `src/links/extract.ts`, `match.ts`, tests, import boundary; AC-1, AC-2, AC-14 | planned |
| S2 read | `src/view/links.ts`, `caller-view.ts`, `tools.ts`, `mcp/tools.ts` descriptions, canvas, revision, link fact in `facts.ts`; AC-3 to AC-7, AC-11, AC-12 (tests) | planned |
| S3 edit | `write-view.ts` over the served view; AC-8 | planned |
| S4 attachments | `config.ts`, `diff.ts`, `explain.ts`, the R49 gate in the views; AC-9, AC-10, AC-13 | planned |
| S5 ship | bench, README, example config, PRD R64, ADR-003 `diff` list, plan; AC-12 (bench), AC-15 | planned |

S1 first; S2 after S1; S3 and S4 after S2, in either order; S5 last.

## Run log

## Independent review

Pending

## Outcome

Pending
