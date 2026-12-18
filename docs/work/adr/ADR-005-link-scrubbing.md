# ADR-005 — Link scrubbing and attachment visibility

**Status:** proposed

## Context

PRD-001 R8 requires every Markdown link, wikilink and embed whose target
is unavailable to the caller to be replaced, when returned or indexed, by
one fixed text; R49 makes a file in a configured attachment folder
servable only if a Markdown note servable to the caller links to or embeds
it, and scrubs canvas files as Markdown. Today no code handles links, so a
link names a hidden file on `read` and in search snippets.

Constraints: denied looks missing on every surface (R10, R51); fail
closed (R9); search is an on-demand scan with no index (ADR-001); the
fact cache may survive a reload but decisions may not (ADR-003 Cache);
the revision is documented as the SHA-256 of the file's bytes
(`README.md:132`) while R36 derives it from the content returned; `edit`
counts `old` in the disk text (`src/view/write-view.ts:568-578`). The
caller reads raw text, not a rendering. Link syntax and resolution follow
Obsidian's documentation (works with; unofficial, not endorsed). Design
detail: DES-001 (`docs/work/design/DES-001-link-scrubbing.md`).

## Options considered

### A. Lexical superset scan, caller-view matching (recommended)

- A scan over the whole text (code, comments, HTML, frontmatter) finds
  every wikilink, Markdown link, reference definition, HTML link attribute
  and vault URL, with spans. A link stays only if some file available to
  the caller matches its linkpath under any rule Obsidian documents
  (relative, vault-absolute, shortest path; extensionless `.md`; exact or
  case-folded).
- Kept or scrubbed is a function of the text and the caller's view, so no
  answer depends on hidden files; R49 uses the same match predicate.
- Linkpaths cached as a content fact in the `FactStore`; revision hashes
  the served bytes; `edit` works on the served text.
- Over-scrubs link syntax in code examples whose target is unavailable.
  About 300 lines of own scanner code, needing table and property tests.

### B. CommonMark parser library, render-faithful

- The mature library for the capability: micromark 4.0.3 (MIT, 112M
  weekly downloads, `npm view`, 2026-12-18) gives node offsets
  (`micromark` readme, "positional info"); wikilinks need an extension.
  Links are taken where a renderer links them; each resolves to one target
  in Obsidian's order.
- Leaves link syntax in code blocks, code spans and comments unscrubbed,
  though the caller reads it as text.
- The wikilink extension `micromark-extension-wiki-link` is 0.0.4
  (`npm view`), failing the constitution's maturity screen (1.0 or later),
  so wikilinks need own code anyway. markdown-it 15.1.0 maps tokens to
  lines only (`dist/markdown-it.d.mts:248-250`, `map: [line_begin,
  line_end]`), too coarse to replace a link in place.
- Picking one target among several matches needs Obsidian's tie-break,
  which is undocumented (`obsidian.d.ts` 6460-6472, "the best match"); a
  file's visibility under R49 would then depend on other files existing.
- Adds micromark and its transitive packages to the dependency screen.

### C. Vault-wide link graph kept current by file watching

- Fast lookups after start.
- `fs.watch` events can be dropped or coalesced (inferred), so the graph
  goes stale against R4 (check at access time); it is an index that must
  be discarded on every policy change (R11) and rebuilt before answering.
  Rejected.

### K0. Keep serving links unchanged

- Fails R8 and R49: a link names a hidden file on `read` and in snippets.

### Attachment folders: configuration key or selector

- A top-level `attachments` list of path globs, evaluated after the rules
  (recommended): rules stay pure functions of caller and file facts.
- A `linked` selector inside rules: "linked from a note the caller can
  read" depends on the caller, which ADR-003 facts cannot (facts are per
  file, `src/contracts.ts` `FileFacts`), and the fact cache could not hold
  it. Rejected.

## Decision

A, because it beats:

- B on leakage: B keeps `[[x]]` inside a code fence, which the caller
  reads as the name `x`; the project already counts tags inside code for
  the same reason (`src/policy/facts.ts:203`). B cannot use a mature
  wikilink parser (0.0.4) and its offset-free alternative cannot splice
  (markdown-it `map`). B's single-target resolution needs an undocumented
  tie-break and makes visibility depend on other files' existence.
- C on correctness: a watched graph is stale by construction against R4
  and R11 (inferred from `fs.watch` semantics; not measured).
- K0: fails R8 and R49.

Rules:

- A link is kept if and only if a file the caller may `list` (and `read`,
  when the link has a heading or block subpath) matches it; every other
  link, its display text included, becomes `{unavailable link}` plus the
  line breaks it held.
- `attachments`: gitignore globs; absent or empty turns R49 off. A file
  under one is available for an action only when the rules allow it and a
  Markdown note outside every attachment folder that the caller may `read`
  holds a link matching it. Removing or narrowing a glob is a widening for
  `diff` and needs the `ack` (R64).
- `revision` is the SHA-256 of the bytes `read` serves: today's value for
  an unscrubbed file. `edit` counts `old` in the served text and refuses
  an occurrence overlapping a scrubbed span; a whole replace of a file
  with a scrubbed span is refused; canvas files with one refuse every
  edit.
- Canvas files are parsed with `yaml` (unique keys) and must equal
  `JSON.parse`'s result, else denied (R9); string values are replaced in
  place.
- Linkpaths are a content fact in the `FactStore`, validated by stat,
  bounded, surviving reloads; availability is memoized per request only.

Components, one job each: `src/links/extract` (spans and linkpaths from
text or canvas), `src/links/match` (does a linkpath match a path),
`src/view/links` (the caller's served view: availability, splice, span
map). No new dependency: `yaml` and `ignore` are screened (ADR-001).

Validation: paired vaults differing only in denied link targets, and only
in unlinked attachments, give byte-identical `read`, `search` and `edit`
answers and revisions; table tests from the cited Obsidian rules; a
property test over random text; bench at 10k notes.

## Risks

Impact × probability, inherent → residual (after this ADR's mitigations).

| Risk (A) | Inherent | Mitigation | Residual |
| --- | --- | --- | --- |
| A link form the scanner misses names a hidden file | 4×3=12 | superset scan over all text, cited syntax table, property test | 4×1=4 |
| Revision hash lets a reader guess a scrubbed name offline | 4×3=12 | hash of served bytes | 4×1=4 |
| `edit` occurrence answers probe hidden text | 4×3=12 | count in served text | 4×1=4 |
| Whole replace deletes links the caller cannot see | 3×3=9 | refused on scrubbed files | 3×1=3 |
| A caller with create embeds guessed attachment names to open the gate | 4×3=12 | documented; limits on attachment folders for writers (owner question 1) | 4×2=8 |
| R49 needs every note's links: slow on large vaults | 2×4=8 | stat-validated cache, run only when `attachments` is set and reached | 2×2=4 |
| Over-scrubbing changes code examples | 2×3=6 | the fixed text is visible; edits around it still work | 2×3=6 |

Overall A: highest score 12 inherent, 8 residual. Chance of any impact-4+
event in a year: about 50% inherent, about 15% residual (inferred).
Value lost by avoiding it (K0): R8 and R49 stay unmet, so any access rule
hiding a file still leaks its name through every note linking it.

## Consequences

- Easier: one predicate decides link availability and attachment
  visibility; no index to invalidate.
- Harder: forward links to notes that do not exist yet are scrubbed too
  (R10 makes missing and denied alike); agents see the fixed text where
  the owner sees a link.
- Locked in: the `attachments` key, its widening rule, the fixed text,
  and the served-bytes revision become public contract.
- Changes to current documents on acceptance: PRD-001 R64 adds "an
  attachment folder removed or narrowed" to its widenings; ADR-003's
  `diff` list the same; README revision wording.
- Open: owner questions 1 to 5 (DES-001); a stat-only resolver probe
  (plan backlog item 7) to cut R49's per-request cost.
