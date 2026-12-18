---
status: planned
release: r04-link-scrubbing
number: 008
size: L
prd: PRD-001.R8, R49, R10, R36, R45, R51, R52, R54
---

# TASK-008 — Link scrubbing and attachment visibility

## Spec

Plan backlog item 2: denied targets leak through links once access rules
hide files. Governing: PRD-001 R8 and R49, with R9, R10, R11, R14, R34,
R36, R45, R51, R52, R54, R56; ADR-001 (no index), ADR-002 (edit modes,
uploads), ADR-003 (rules, fact cache, `diff` and `ack`, G10); ADR-005
(proposed, must be accepted first); design
[DES-001](../../design/DES-001-link-scrubbing.md). Owner answers to the
planning questions W34 to W38 and W80 to W83 apply; the defaults are written
here.

- AC-1: Extraction finds, with its span, linkpath,
  subpath and rendered flag, every row of DES-001's link table: wikilinks
  and embeds with heading, block, alias, PDF page and table-escaped `\|`;
  Markdown links and images with angle-bracket, balanced-parenthesis,
  spaced, percent-, entity- and backslash-encoded destinations, an encoded
  `#` read once (`&#35;` and `\#` split, `%23` stays in the path), link
  text over several lines and nested brackets; reference definitions at
  line start, after block-quote and list markers (`-`, `+`, `*`, and
  ordered markers of one to nine digits with any start number, such as
  `1.`, `2.`, `10)` and `123456789.`, while `1234567890.` is not one) and
  indented, with the destination on the next line; full,
  collapsed and shortcut reference uses, text included, labels matched
  after case fold and whitespace collapse; witnessing only by a rendered
  use bound to the label's first, rendered, certainly valid definition,
  never by an unused, shadowed, paragraph-interrupting or code-only one; HTML `href`, `src`, `srcset`, `data`, `poster`,
  `background`, `xlink:href`, quoted and unquoted; `obsidian://` `file`
  and `path`, and `file:` URLs; quoted frontmatter wikilinks; each also
  inside a code fence, code span, `%%` comment and HTML comment, flagged
  not rendered. External schemes are not links. Test:
  `src/links/extract.test.ts`, one case per row named `PRD-001.R8`, plus a
  property test that every `[[`...`]]` in random text lies inside a span.
- AC-2: `resolve` returns the single best match per DES-001's steps:
  relative before vault path before suffix; `./` and `../` relative only;
  a leading `/` vault path only; canvas `file` and `background`,
  `obsidian://` `path` and `file:` URLs the exact path only, so a visible
  `diagram.png.md` keeps no reference to a hidden `diagram.png`; a
  candidate unservable to `list` (malformed canvas, over `fileBytes`,
  invalid UTF-8) never wins and never shadows a later match; exact
  before lowercase;
  `L` before `L.md`, and never `L.md` for an `L` ending in `.md`; suffix
  ties by fewest segments, then code unit order; nothing above the root;
  the `getFirstLinkpathDest` example from DES-001; a bare alias resolves
  only to a file by that name. Each case also checks that removing a
  non-winning path changes nothing. Test: `src/links/resolve.test.ts`.
- AC-3: `read` of a Markdown note replaces each link whose target is
  denied, missing, excluded, of a type outside the allowlist, in a dot
  folder or outside the caller's allows with `{unavailable link}` plus the
  span's line breaks, display text and reference uses included, and keeps
  byte for byte every link that resolves to an available file; a link with
  a heading, block or page subpath also needs `read` on its winner, with no
  fallback to another match; subpath existence is not checked; a
  subpath-only link is kept. Test: `src/view/tools.test.ts`, `PRD-001.R8`
  cases.
- AC-4: Paired vaults, each pair differing only in a hidden versus a
  missing target, or only in hidden link text and length with the served
  text equal, give byte-identical `read`, `search` (hits, snippets, line
  numbers, counts, both sides of `limit` and of `searchBytes`), `list`
  (names, cursors), revisions and audit outcome, reason and bytes, for the
  linking note and for unrelated notes. Test: `src/view/tools.test.ts`,
  `PRD-001.R45` and `R51`.
- AC-5: `search` matches and charges the served text: a query for a
  scrubbed name finds nothing in the linking note, a query for the fixed
  text finds it, and a note whose hidden link is longer than the fixed
  text does not cross `searchBytes` sooner. Test: `src/view/tools.test.ts`,
  `PRD-001.R14` and `R52`.
- AC-6: Canvas files: `file` and `subpath` of a file node scrubbed
  together, `background` values, links in text nodes and vault URLs in
  link nodes scrubbed in place; the served canvas parses as JSON and equals
  the original outside the replaced tokens; `\u` and `\/` escaped strings
  are decoded before matching; a canvas with a duplicate key, or whose
  `yaml` parse differs from `JSON.parse`, is unavailable to `read`, not
  listed and not found by `search`. Test: `src/links/extract.test.ts` and
  `src/view/tools.test.ts`, `PRD-001.R49` and `R9`.
- AC-7: `revision` is the SHA-256 of the served bytes, asserted as exact
  digests: unchanged for a file with nothing scrubbed; for a scrubbed file
  with a BOM and with non-ASCII text, the digest of the spliced bytes with
  the BOM kept; equal across the paired vaults of AC-4; the revision
  returned by `create` and `edit` equals the one a reread returns. Test:
  `src/view/tools.test.ts`, `src/view/write-view.test.ts`, `PRD-001.R36`.
- AC-8: `edit` with `old` counts occurrences in the served text, refuses
  one overlapping a scrubbed span, and leaves hidden links on disk intact;
  `old` equal to a scrubbed name answers "old text not found" in both
  paired vaults; whole `content` replace of a file with a scrubbed span is
  refused; `append` keeps hidden links; a canvas with a scrubbed span
  refuses every mode; a stale served revision answers `conflict`; a disk
  change between the view and the commit answers `conflict` (audit reason
  `conflict-in-flight`); a target's availability changing during the
  request leaves the disk bytes correct and the next edit with the old
  revision answers `conflict`; the audit `bytes` is the served size; an
  edit whose disk result exceeds `fileBytes` answers too-large (DES-001
  N5); an edit or create whose link resolution hits a bound or the
  deadline answers the limit and leaves the file unchanged. Test: `src/view/write-view.test.ts`, `PRD-001.R36` and `R57`.
- AC-9: Configuration accepts `attachments` (gitignore globs, validated
  like `path` selectors), absent meaning off; `diff` reports every change
  other than an added glob as a widening, and startup and reload refuse it
  without the `ack`. Test: `src/config/config.test.ts`,
  `src/policy/diff.test.ts`, `src/wiring.test.ts`, `PRD-001.R64`.
- AC-10: With `attachments` set, a file under an attachment folder is
  listed, makes its folder visible, advances a cursor or search counter,
  is found by name, read, edited, moved from or deleted, or kept as a link
  target only when the rules allow it and a rendered link in a Markdown
  note outside every attachment folder that the caller may read resolves
  to it among the caller's listable files. Cases per caller: a witness
  readable by one caller and not another; a link only in code; two
  same-named attachments (only the winner opens); a witness the caller
  created, and one it edited or appended to (both open, per W34 option
  a); a create or edit that adds or removes an attachment's only witness
  returns the revision a reread returns, and so does a created note whose
  explicit link names its own path or a moved note's link resolved at its
  new path; a witness edited, deleted or made unreadable, also by a
  `.gitattributes` change that leaves the note untouched, after the scan
  and before the reply or the writer call (a test hook) leaves the
  attachment missing for that request; a chain
  through a Markdown note in an attachment folder (stays closed); a canvas (never a witness); create, upload and move destinations
  checked by the rules alone, so an upload then an embed works; a create
  onto a hidden attachment answers "exists". Paired vaults differing only
  in unlinked attachments give identical `list`, `search` and `read`
  answers, also with `searchFiles`, `searchBytes` or the deadline (a test
  hook aborting at the scan's Nth open) hit during the scan: a missing and
  an existing unlinked attachment then give the same limit answer. A
  basename-only link in a canvas, in code and in an attachment-folder
  note triggers the scan whether or not a file by that name exists, and
  paired vaults differing only in a same-named unlinked attachment give
  identical answers, also at a bound. Test:
  `src/view/tools.test.ts`, `src/view/write-view.test.ts`, `PRD-001.R49`.
- AC-11: Link facts are cached per path in the `FactStore`, reused while
  the stat is unchanged, re-extracted after an external rewrite, dropped
  after a rename or delete (the fresh walk), not cached for a racy file or
  a short read, bounded by entries and bytes, kept across a rules reload;
  no availability or witness survives a request; a witness removed, edited
  to drop its link, or made unreadable closes the gate on the next
  request. Test: `src/policy/facts.test.ts`, `src/view/tools.test.ts`,
  `PRD-001.R11` and `R49`.
- AC-12: Counters show each file's availability decided at most once per
  request, bucket visits at most the sum of path depths, one parse per
  changed note, and bytes read equal to the witnesses' sizes cold and zero
  warm with `Vault.stat`; the R49 scan charges `searchFiles` and
  `searchBytes` each witness's size with every link scrubbed (equal across
  paired vaults differing in hidden link length) and ends with the limit
  answer past either; a walk ends with the limit answer past the entry
  budget (1,000,000 entries or 64 MiB of names, W83; a test lowers both),
  also when one folder alone exceeds it, with no more than the budget's
  entries buffered before the stop; with 10,000 attachments and 10
  witnesses, decisions and bytes stay proportional to the witnesses; at the
  deadline it ends with the time-limit answer and starts no further open
  (a test counts opens after abort); a facts failure makes that target
  unavailable. Bench at 10,000 notes, evidence in
  `docs/records/verification/TASK-008-bench.md`: warm `read` of a 50-link
  note p95 under 1 s; warm `list` of an attachment folder p95 under 2 s,
  also with 10,000 attachments and 10 witnesses;
  cold values of both recorded; median `read` time of a note linking a
  denied target versus a missing one recorded (R54), and the time-limit
  rate of each at a deadline set to the median. Test:
  `src/view/tools.test.ts`, `PRD-001.R52`, `R54` and `R9`.
- AC-13: No caller response, error message or request log line names a
  hidden target or a witness; a direct request for a file R49 hides is
  audited with the keyed path hash and the outcome and reason of a missing
  file; `explain` and `audit --as` show the R49 result and `explain` the
  witness, and their effective decision equals the MCP outcome for the same
  caller, action and path; `dry-run` prints per attachment glob the number
  of files it covers. Test: `src/view/tools.test.ts` (`PRD-001.R19`,
  `R20`), `src/cli.explain.test.ts`, `src/policy/explain.test.ts`
  (`PRD-001.R64`), `src/dryrun/dryrun.test.ts`.
- AC-14: `src/links/` imports nothing from `policy`, `view`, `resolver`,
  `fs`, `node:fs` or `node:fs/promises`. Test: an import-boundary test in
  `src/links/`.
- AC-15: README states what is scrubbed, the fixed text, the revision
  rule, the edit refusals, the residuals N1 to N13 of DES-001 and the
  answer to owner question W34; the read and edit tool descriptions name the
  fixed text; the example configuration documents `attachments`; PRD-001
  R64 and ADR-003's `diff` list name the new widening; plan backlog item 2
  is removed and item 7 loses the stat-only probe if W81 lands it here.
  Check: `make docs` and review of the diff.

## Scope

Expected files: `src/links/extract.ts`, `src/links/resolve.ts` and their
tests (new); `src/view/links.ts` (new, the caller's served view and R49
scan); `src/view/caller-view.ts`, `src/view/write-view.ts`,
`src/view/tools.ts`, `src/view/access.ts`, `src/policy/vault.ts`
(`Vault.stat`; canvas check in `judge`), `src/resolver/resolver.ts` (a
stat-only open, W81), `src/resolver/fd.ts` (the entry budget in
`heldEntries`),
`src/policy/facts.ts`, `src/policy/diff.ts`, `src/policy/explain.ts`,
`src/dryrun/dryrun.ts`, `src/config/config.ts`, `src/contracts.ts`,
`src/mcp/tools.ts`, `src/wiring.ts`, `src/cli.ts`, their tests; `bench/`;
`examples/config.example.yaml`; `README.md`;
`docs/current/product/PRD-001-gummy-vault-mcp.md` (R64);
`docs/current/adr/ADR-003-access-rules.md` (`diff` list);
`docs/current/plan.md`; `docs/records/verification/TASK-008-bench.md`.

Negative scope: no new dependency or configuration key besides
`attachments`; no persistent index or file watcher; no scrubbing of
`.txt`, `.json` other than canvas, svg, html, PDF or Office files; no
transclusion of embeds; no link rewriting on move; no witness chains; no
change to search ranking or the writer's commit protocol
(`src/write/writer.ts` stays unchanged); no other resolver change than the
stat-only open and the entry budget.

## Plan

ADR-005 and DES-001 accepted first. Evidence first per slice: the
paired-vault tests of AC-4 and AC-10 fail before the slice that closes
them. Reuse: `parseRel` (`src/view/`), `FactStore`'s LRU, stat check and
racy guard, `readChecked`'s descriptor checks, `HeldBatch`, `InOrder` and
`OPEN_CONCURRENCY` for batched opens, `ignore` for the `attachments`
globs, `yaml` for canvas parsing, `revisionOf` for hashes, the request's
search counters for the R49 scan. The writer keeps its revision check:
`edit` passes it the SHA-256 of the disk bytes it read after checking the
caller's served revision. The stat-only open touches the resolver, which
TASK-011 (r04-resolver) also changes: whichever lands second moves onto
the other's tip. Verification per slice: `make test` on the touched
suites, then `make verify` once on the final tree; review by another model
family per slice (risk: security-sensitive). Rejected alternatives:
ADR-005 B, C and the every-match and vault-wide resolution rules.

## Slices

| Key | Scope | Status |
| --- | --- | --- |
| S1 links | `src/links/extract.ts`, `resolve.ts`, tests, import boundary; AC-1, AC-2, AC-14 | planned |
| S2 read | `src/view/links.ts`, `caller-view.ts`, `tools.ts`, `mcp/tools.ts` descriptions, canvas, revision, search charge, link fact in `facts.ts`; AC-3 to AC-7, AC-11, AC-12 (tests, R49 off) | planned |
| S3 edit | `write-view.ts` over the served view, write revisions and audit bytes; AC-8 | planned |
| S4 attachments | `config.ts`, `diff.ts`, `wiring.ts`, `explain.ts`, `dryrun.ts`, `cli.ts`, the entry budget in `resolver/fd.ts`, the R49 gate and scan in the views; AC-9, AC-10, AC-13 | planned |
| S5 stat | `Vault.stat` and the resolver's stat-only open, used by the R49 scan; AC-12 warm bytes (W81) | planned |
| S6 ship | bench, README, example config, PRD R64, ADR-003 `diff` list, plan; AC-12 (bench), AC-15 | planned |

S1 first; S2 after S1; S3 and S4 after S2, in either order; S5 after S4;
S6 last.

## Run log

## Independent review

Pending

## Outcome

Pending
