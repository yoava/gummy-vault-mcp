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
closed (R9); bounded work (R52); search is an on-demand scan with no index
(ADR-001); the fact cache may survive a reload but decisions may not
(ADR-003 Cache); the revision is documented as the SHA-256 of the file's
bytes (`README.md:132`) while R36 derives it from the content returned;
`edit` counts `old` in the disk text (`src/view/write-view.ts:568-578`).
The caller reads raw text, not a rendering. Link syntax follows
Obsidian's documentation (works with; unofficial, not endorsed); Obsidian
resolves a link to "the best match" (`getFirstLinkpathDest`, obsidian-api
`obsidian.d.ts` 6460-6472) by an order it does not document. Design detail:
DES-001 (`docs/work/design/DES-001-link-scrubbing.md`).

## Options considered

### A. Lexical superset scan, caller-view resolution (recommended)

- A scan over the whole text (code, comments, HTML, frontmatter) finds
  every wikilink, Markdown link, reference definition and use, HTML link
  attribute, vault URL and canvas path, with spans, and flags each hit as
  rendered or not (code, comments, unsure: not rendered).
- Each link resolves to one file, the best match among the files available
  to the caller, by a fixed order per syntax (DES-001). Kept or scrubbed is
  a function of the text and the caller's view, so no answer depends on
  hidden files.
- R49: only rendered wikilinks, Markdown links, embeds and reference uses
  bound to their label's first definition, in readable Markdown notes
  outside attachment folders, open the gate, each for the one file it
  resolves to among the caller's listable files; each witness is rechecked
  at access time.
- Linkpaths cached as a content fact in the `FactStore`; revision hashes
  the served bytes; `edit` works on the served text; search charges served
  bytes.
- Over-scrubs link syntax in code examples whose target is unavailable.
  About 400 lines of own scanner and resolver code, needing table and
  property tests.

### B. CommonMark parser library, render-faithful

- The mature library for the capability: micromark 4.0.3 (MIT, 112M
  weekly downloads, `npm view`, 2026-12-18) gives node offsets
  (`micromark` readme, "positional info"); wikilinks need an extension.
  Links are taken only where a renderer links them.
- Leaves link syntax in code blocks, code spans and comments unscrubbed,
  though the caller reads it as text.
- The wikilink extension `micromark-extension-wiki-link` is 0.0.4
  (`npm view`), failing the constitution's maturity screen (1.0 or later),
  so wikilinks need own code anyway. markdown-it 15.1.0 maps tokens to
  lines only (`dist/markdown-it.d.mts:248-250`, `map: [line_begin,
  line_end]`), too coarse to replace a link in place.
- Adds micromark and its transitive packages to the dependency screen.

### C. Vault-wide link graph kept current by file watching

- Fast lookups after start.
- `fs.watch` events can be dropped or coalesced (inferred), so the graph
  goes stale against R4 (check at access time); it is an index that must
  be discarded on every policy change (R11) and rebuilt before answering.
  Rejected.

### K0. Keep serving links unchanged

- Fails R8 and R49: a link names a hidden file on `read` and in snippets.

### Resolution rule

- Every match counts (the earlier draft): a relative link also counts for
  an unrelated suffix match, and `[[x]]` opens the gate for every `x`.
  Rejected: R49 would open for files no note links to.
- Vault-wide winner, as Obsidian picks: adding a hidden duplicate that
  outranks a visible file turns a kept link into a scrubbed one, which
  tells hidden from missing (R10). Rejected.
- Winner among the caller's files (recommended): a hidden file never takes
  part, so it cannot change an answer; where Obsidian's own target is
  hidden or its tie-break differs, the link resolves to a file the caller
  may list anyway (DES-001 residual N1).

### Attachment folders: configuration key or selector

- A top-level `attachments` list of path globs, evaluated after the rules
  (recommended): rules stay pure functions of caller and file facts.
- A `linked` selector inside rules: "linked from a note the caller can
  read" depends on the caller, which ADR-003 facts cannot (facts are per
  file, `src/contracts.ts` `FileFacts`), and the fact cache could not hold
  it. Rejected.

## Decision

A with the caller-view winner, because it beats:

- B on leakage: B keeps `[[x]]` inside a code fence, which the caller
  reads as the name `x`; the project already counts tags inside code for
  the same reason (`src/policy/facts.ts:203`). A keeps B's render-faithful
  view where it matters, for R49's "links to", through the rendered flag.
  B cannot use a mature wikilink parser (0.0.4) and its offset-free
  alternative cannot splice (markdown-it `map`).
- C on correctness: a watched graph is stale by construction against R4
  and R11 (inferred from `fs.watch` semantics; not measured).
- K0: fails R8 and R49.

Rules:

- A link is kept if and only if it resolves to a file available to the
  caller (listable, and past R49), and the caller may `read` that file
  when the link has a subpath; every other link, its display text and
  reference uses included, becomes `{unavailable link}` plus the line
  breaks it held.
- `attachments`: gitignore globs; absent or empty turns R49 off. A file
  under one passes R49 for a caller only when a rendered link in a
  Markdown note outside every attachment folder that the caller may `read`
  resolves to it among the caller's listable files. Any change other than
  adding a glob is a widening for `diff` and needs the `ack` (R64).
- The R49 scan is triggered by the request's path against the globs, and
  by the form of each link not covered by a witness the caller reads (a
  path under a glob, or a linkpath that can reach the suffix step), never
  by what exists, so a missing and an unlinked attachment meet the same
  bounds. It charges `searchFiles` and `searchBytes` only what the
  caller's view fixes (each witness's size with every link scrubbed),
  opens 16 files at a time, starts none after the deadline, and ends the
  request with a limit answer when a bound is reached; no partial result.
  Hidden work is bounded by the deadline and a per-request budget of
  directory entries and entry-name bytes, charged as each entry is read,
  before a folder is buffered and sorted.
- Resolution runs over the files `list` would show: a candidate must pass
  the same servability verdict as `list`, `search` and `read` (size,
  encoding, canvas parse), so an unservable file never wins a lookup.
- Before a reply or a writer call, each witness the reply relies on has
  its `read` decision redone with the current rules and a fresh coverage
  probe, and is re-read if its stat changed; one that no longer witnesses
  makes its attachment unavailable. Every bound is met before a write
  commits, and its served revision is computed over the prospective path
  set.
- `revision` is the SHA-256 of the served bytes: today's value for an
  unscrubbed file. Every write returns the served revision of what it
  committed. `edit` counts `old` in the served text and refuses an
  occurrence overlapping a scrubbed span; a whole replace of a file with a
  scrubbed span is refused; canvas files with one refuse every edit.
- Canvas files are parsed with `yaml` (unique keys) and must equal
  `JSON.parse`'s result, else unavailable (R9); string tokens are replaced
  in place, a file node's `file` and `subpath` together.
- Linkpaths are a content fact in the `FactStore`, validated by stat,
  bounded, surviving reloads; availability is memoized per request only.

Components, one job each: `src/links/extract` (spans, linkpaths, rendered
flags from text or canvas), `src/links/resolve` (the best match for a link
among given paths), `src/view/links` (the caller's served view: sets,
availability, R49 scan, splice, span map). No new dependency: `yaml` and
`ignore` are screened (ADR-001).

Validation: paired vaults differing only in hidden link targets, in hidden
link text and length, and only in unlinked attachments, give
byte-identical `read`, `search`, `list` and `edit` answers and revisions;
table tests from the cited Obsidian and CommonMark rules; a property test
over random text; counters of bytes, parses and visits; bench at 10k notes.

## Risks

Impact × probability, inherent → residual (after this ADR's mitigations).

| Risk (A) | Inherent | Mitigation | Residual |
| --- | --- | --- | --- |
| A link form the scanner misses names a hidden file | 4×3=12 | superset scan over all text, reference uses, cited syntax table, property test | 4×1=4 |
| R49 opens for a file no note links to | 4×3=12 | one winner per link, rendered links only | 2×2=4 (N1) |
| Revision hash lets a reader guess a scrubbed name offline | 4×3=12 | hash of served bytes | 4×1=4 |
| `edit` occurrence answers probe hidden text | 4×3=12 | count in served text | 4×1=4 |
| Search bounds tell hidden link lengths | 3×3=9 | charge served bytes | 2×1=2 (N5, `fileBytes`) |
| Whole replace deletes links the caller cannot see | 3×3=9 | refused on scrubbed files | 3×1=3 |
| A caller with `create` or with `edit` on a witness adds links to guessed attachment names to open the gate | 4×3=12 | none in option a; operator rules withholding those rights remove it (owner question W34) | 4×3=12 where both rights are granted |
| R49 needs every note's links: slow or unbounded on large vaults | 3×4=12 | lazy path-triggered scan, view-fixed charges, walk ceiling, stat-validated cache, stat-only open (W81) | 2×2=4 |
| A missing and an unlinked attachment answer differently at a bound | 3×3=9 | scan triggered by path, view-fixed charges | 2×2=4 (timing, N3) |
| A witness revoked during a request still opens the gate | 3×2=6 | access-time recheck of the `read` decision and the note | 2×1=2 (N6) |
| A malformed or oversized file wins a lookup and shadows the servable match | 3×2=6 | resolution over servable files only | 1×1=1 |
| One huge folder is buffered and sorted without bound | 3×2=6 | per-request entry and name-byte budget | 2×1=2 (N12, W83) |
| A basename-only link in a canvas or code costs a scan with no attachment involved | 2×3=6 | link facts cache, `Vault.stat` | 2×2=4 (N13) |
| Timing or the deadline tells a hidden target from a missing one | 2×3=6 | memoized decisions; recorded R54 evidence | 2×2=4 (N3) |
| Over-scrubbing changes code examples | 2×3=6 | the fixed text is visible; edits around it still work | 2×3=6 |

Overall A: highest score 12 inherent, 12 residual (writer authority, where
the configuration grants it; 4 otherwise). Chance of any impact-4+ event in
a year: about 50% inherent; about 40% residual with writer callers that
hold both rights, about 15% without (inferred).
Value lost by avoiding it (K0): R8 and R49 stay unmet, so any access rule
hiding a file still leaks its name through every note linking it.

## Consequences

- Easier: one resolver decides link availability and attachment
  visibility; no index to invalidate.
- Harder: forward links to notes that do not exist yet are scrubbed too
  (R10 makes missing and denied alike); agents see the fixed text where
  the owner sees a link; where Obsidian's undocumented tie-break differs,
  a kept link may point the agent at another same-named file.
- Locked in: the `attachments` key, its widening rule, the fixed text,
  and the served-bytes revision become public contract.
- Changes to current documents on acceptance: PRD-001 R64 adds "a changed
  or removed attachment glob" to its widenings; ADR-003's `diff` list the
  same; README revision wording.
- Open: owner questions W34 to W38 and W80 to W83 (DES-001).
