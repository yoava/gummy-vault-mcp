# DES-001 — Link scrubbing and attachment visibility

**Status:** draft

## Requirements

PRD-001 R8 (link scrubbing), R49 (attachments, canvas scrubbing), and what
they constrain: R10 (denied looks missing), R11 (filter before use), R14
(search), R36 (revision from the returned content), R51 (one caller view),
R56 (hidden content), R9 (fail closed), R45 (paired-vault leak tests).
Governing: ADR-001 (on-demand search, no index), ADR-002 (edit modes,
uploads), ADR-003 (access rules, fact cache, G7, G10). Proposed:
[ADR-005](../adr/ADR-005-link-scrubbing.md), needed because this design
adds a configuration key, changes the documented revision contract and adds
a link cache (section ADR below).

## Context and constraints

- Today every Markdown and canvas file is served as written: a link to a
  file the access rules hide, `[[archive/plan]]`, names it (`read`,
  `caller-view.ts:332-342`; search snippets, `caller-view.ts:264-265`). No
  code handles links (`grep -ri wikilink src/`: no match).
- The caller reads raw text, not a rendering. A link in a code block,
  comment or HTML attribute names its target as plainly as one in prose.
  Precedent: inline tags count inside code "so no rendering choice hides
  one" (`src/policy/facts.ts:203`).
- `revision` is documented as the SHA-256 of the file's bytes
  (`README.md:132`); R36 asks for one derived from the content returned.
  Hashing bytes that hold a scrubbed name gives an offline guessing oracle.
- `edit` matches `old` against the bytes on disk (`write-view.ts:568-578`),
  so its "not found" and "occurs more than once" answers count text the
  caller cannot see.
- Bench, 10,000 notes (`docs/records/verification/TASK-003-bench.md`):
  walk 148 ms; open and judge 118 us per note at 16 concurrent; content
  facts 170 us per note cold, 15 us warm; full-scan search p50 2.4 s.

### How Obsidian links (primary sources)

Obsidian is a works-with client (unofficial, not endorsed).

- Formats: wikilink `[[Note]]`, `[[Note.md]]`, and Markdown
  `[text](Note%20name.md)`; Markdown destinations are URL-encoded
  ([help: links](https://obsidian.md/help/links)).
- `#Heading` (repeatable for subheadings) and `#^block-id` subpaths; `|`
  sets display text; a non-Markdown target needs its extension
  (`[[Figure 1.png]]`); "a string which contains `# | ^ : %% [[ ]]` may
  not work as a link" (same page).
- Embeds: `!` before any internal link; images take `|640x480`, PDFs
  `#page=N&height=H`; canvases embed too
  ([help: embeds](https://obsidian.md/help/embeds)).
- Aliases are frontmatter values; choosing one inserts
  `[[Artificial Intelligence|AI]]`, the alias as display text
  ([help: aliases](https://obsidian.md/help/aliases)). Whether a bare
  `[[AI]]` resolves is not documented, so an alias is treated as display
  text and a bare alias as a linkpath that must match a file name.
- Properties: links in text and list properties are quoted `"[[Link]]"`
  ([help: properties](https://obsidian.md/help/properties));
  `FrontmatterLinkCache` (obsidian-api `obsidian.d.ts` at 3dd534d,
  4878-4888).
- Resolution: `getFirstLinkpathDest('foo/bar', 'baz/qux.md')` returns
  `baz/foo/bar.md` or `some/other/path/foo/bar.md` ("the best match",
  `obsidian.d.ts` 6460-6472); generated links use the file name when it is
  unique, else the full path (`fileToLinktext`, 6491-6505); the "new link
  format" setting writes shortest, relative or vault-absolute paths
  ([help: settings](https://obsidian.md/help/settings)). The tie-break
  between several suffix matches is not documented.
- Parsed reference kinds: `[[x]]`, `[[x|y]]`, `[y](x)` links; `![[x]]`,
  `![y](x)` embeds (`obsidian.d.ts` 4222-4232, 5543-5553); reference
  definitions `[google]: https://google.com` (`ReferenceLinkCache`, 2446-2453).
- Markdown: CommonMark and GFM ([help: Obsidian flavored
  Markdown](https://obsidian.md/help/obsidian-flavored-markdown)); backslash
  escapes and entity references apply inside link destinations
  (CommonMark 0.31.2 sections 2.4, 2.5).
- Canvas (JSON Canvas 1.0, <https://jsoncanvas.org/spec/1.0/>): file nodes
  `file` (path) and `subpath`; group nodes `background` (image path); text
  nodes `text` (Markdown); link nodes `url`.

## Proposed design

### What counts as a link

A lexical scan over the whole decoded text, frontmatter, code, comments
and HTML included, finds a superset of what any renderer links. Each hit
yields a span (start, end) and one canonical linkpath plus subpath:

| Kind | Syntax found | Linkpath | Span replaced |
| --- | --- | --- | --- |
| Wikilink, embed | `[[...]]`, `![[...]]` on one line | text before the first `#` or `\|` (a `\` ending it, from a table's `\|`, dropped) | whole construct, display text included |
| Markdown link, image | `[text](dest "title")`, `![...](...)` | `<dest>`, or a bare dest with balanced parentheses, or up to the line's closing `)` when it holds spaces; entity, backslash and percent decoding in that order (raw text when percent decoding fails) | from the matching `[` (searched back to a blank line) to `)`; from `](` when no `[` matches |
| Reference definition | `^ {0,3}[label]: dest` | dest, decoded as above | the definition, title included |
| HTML attribute | `href`, `src`, `srcset` (each item), `data`, `poster`, `background`, `xlink:href` inside `<...>` | the value | the value |
| Vault URL | `obsidian://...?file=` or `path=` anywhere; `file:` URLs | `file` decoded; `path` and `file:` made root-relative when inside the root | the URL |
| Canvas | `file`, `background` values; every string value scanned as Markdown | the value (vault path) | the string value, in place |

A destination with another URL scheme (`https:`, `mailto:`; a scheme of
at least two characters) is external and kept. A subpath-only link
(`[[#Heading]]`, `[](#x)`) targets its own file.

### Matching a linkpath to a file

`matches(linkpath, source, file)` is a pure predicate. With `L` the NFC
linkpath and forms `{L, L + ".md"}`, `file` matches when, for some form `F`
and comparing exact or case-folded (`view/fold.ts`):

1. relative: `file` equals `F` joined to the source's folder with `.` and
   `..` resolved (climbing above the root matches nothing);
2. vault-absolute: `file` equals `F` with any leading `/` removed;
3. shortest path: `file` equals `F` or ends with `/` + `F`.

This covers every rule the sources state and does not depend on the
undocumented tie-break.

### Availability, decided only from the caller's view

A link is kept if and only if at least one file available to the caller
matches it; otherwise its span is replaced. Available means: a candidate
from the vault walk (`Vault.candidates`, so dot folders and types outside
the allowlist are never available), servable on open, `list` allowed by
the access rules (`FileAccess`), `read` also allowed when the link has a
heading or block subpath (owner question 2), and, for a file in an
attachment folder, the R49 condition below.

The result is a function of the note's text and the caller's view only:
a denied target, a missing one, an excluded one and one outside the
caller's grants all scrub alike (R10), and a kept link names a file the
caller can list anyway. Ambiguity cannot leak: a hidden `b/x.md` changes
nothing while a visible `a/x.md` matches `[[x]]`. A failure to evaluate
a target (facts probe error, deadline) scrubs the link (R9); it never
fails the read.

### The fixed text

Every scrubbed span becomes `{unavailable link}` followed by the line
breaks the span held, so line numbers match the file on disk. Braces form
no Markdown or wikilink syntax, so the text never becomes a link (owner
question 4). In canvas JSON the replaced string value holds the same text.
Facts are computed from the disk bytes, so a replacement inside
frontmatter changes no decision.

### What each surface returns

- `read`: the scrubbed text of Markdown and canvas files; other types
  unchanged.
- `search`: no index, as now (ADR-001). Content matching, hit counts,
  `limit` and snippets use the scrubbed text of each file the caller may
  read, so a query for a scrubbed name finds nothing and a query for the
  fixed text finds it. Name-only hits are unchanged except for R49.
- `revision`: SHA-256 of the served bytes, the disk bytes with each
  scrubbed span spliced at byte offsets (BOM kept). Unscrubbed files keep
  today's value.
- `edit`: the view reads the file, rebuilds the scrubbed view and checks
  the caller's revision against it, then hands the writer the SHA-256 of
  the disk bytes it read, so the writer's unchanged recheck before commit
  (`writer.ts:264-273`) catches a concurrent change. `old` is counted in
  the served text: exactly one occurrence, not overlapping a scrubbed span,
  mapped back to disk offsets. `content` (whole replace) is refused on a
  file with a scrubbed span, since it would delete links the caller cannot
  see; `append` is unchanged. Canvas files with a scrubbed span refuse
  every edit mode.
- `create`, `move`, `delete`: no content returned; unchanged, apart from
  the returned revision (served bytes).
- Errors: no message names a link target; resolution never throws to the
  caller.
- Audit: unchanged fields; `bytes` is the served size. No link target is
  recorded.

### Attachment visibility (R49)

- Configuration: `attachments`, a list of gitignore globs (as `path`
  selectors) naming attachment folders; absent or empty turns R49 off.
- A file under an attachment folder is available to a caller for an
  action only if the access rules allow it and some Markdown note outside
  every attachment folder, which the caller may `read`, holds a link that
  `matches` the file. A note inside an attachment folder never counts, so
  the condition has no recursion. Canvas links do not count (R49 names
  Markdown notes; owner question 3).
- The condition applies on every surface: `list` entries and folder
  visibility, search name hits, `read`, writes' "may the caller see this"
  checks, and link availability above.
- `matches` alone decides "links to", so a file's visibility never
  depends on which other files exist: when `[[logo.png]]` matches
  `a/logo.png` and `b/logo.png`, both count as linked. Obsidian's choice
  among several matches is undocumented; picking one would make one file's
  visibility depend on another's existence, an oracle.

### Link cache and cost

- Extracted linkpaths are a content fact: cached per path in the
  `FactStore` LRU, validated by the stat fields ADR-003 uses, bounded by
  entries and bytes, surviving a rules reload because they hold no
  decision (ADR-003 Cache). Availability is memoized per request only.
- Per request, built lazily once: a walk (148 ms at 10k); a map from each
  path suffix (by segments, folded) to paths, O(sum of path depths); each
  candidate file's availability decided at most once. Work is O(files +
  links in the served files); a note with many links to one name costs one
  lookup per distinct linkpath.
- `read` of a note without links skips the walk. `search` reuses its own
  walk.
- R49 runs only when `attachments` is set and the request reaches a path
  in an attachment folder. It needs every note's links: one open per note
  through the resolver (about 1.2 s at 10k, bench stage "16 at a time"),
  parsing only notes whose stat changed. Within `timeMs` (15 s); a
  stat-only resolver probe (plan backlog item 7) would cut it.

## Places a scrubbed target could still leak

| Surface | Handling | Residual |
| --- | --- | --- |
| `read` text | scrubbed | none known |
| search matches, counts, snippets, line numbers | matched on scrubbed text; replacement keeps line breaks | none known |
| `revision` | hash of served bytes | changes when the file changes, a hidden link included: a one-bit change signal |
| `edit` occurrence answers | counted in the served text | none known |
| `edit` whole replace | refused on scrubbed files | the refusal says the file holds a scrubbed span, which `read` shows anyway |
| list names, folder visibility | R49 gate before entries, counts and cursors | none known |
| response-size limit | measured on the served value (`tools.ts:104`) | none known |
| errors | fixed messages; no target named | none known |
| audit | records the requested path only | none known |
| `explain`, `audit --as` | local operator CLIs; show the R49 result | operator-only by design (R64) |
| `dry-run` | caller-independent; R49 is per caller | documented; `audit --as P` shows it |
| timing | hidden targets may need content facts | same class as plan backlog item 7 |
| create or upload onto a hidden attachment's name | "exists" refusal | already documented (R34) |
| a writer embeds a guessed attachment name in a note it can create | gate opens for that name | owner question 1 |
| `.txt`, `.json`, svg, html, PDF, Office files | not scrubbed (R8 covers Markdown, R49 canvas) | owner question 5 |
| prose or a property naming a file without link syntax | not a link | out of scope; no parser can find it |

## ADR

Needed under AGENTS.md section 3: `attachments` and its widening rule
become public configuration contract (R64 lists widenings), the documented
revision contract changes (`README.md:132`), and a link cache is
load-bearing structure. No new dependency. Draft:
[ADR-005](../adr/ADR-005-link-scrubbing.md).

## Architecture rules

- `src/links/` has one job: find links and match linkpaths to paths. Pure,
  no I/O, no policy import (guard: an import-boundary test like
  `test-isolation.test.ts`).
- Only the views decide availability; `src/links/` never sees a caller.
- Every file opened for resolution or R49 goes through `Vault.get` (R1).

## Data and security

No new persisted data. The link cache holds linkpaths from vault files in
memory, like content facts; it is never returned and never audited.

## Rollout and rollback

Scrubbing is always on (R8). `attachments` defaults off. Revision values
change only for files with scrubbed spans, so a client holding an older
revision of such a file gets one conflict and rereads. Rollback is a
revert; nothing is stored.

## Alternatives

ADR-005 compares the parser-based design (CommonMark library, render-faithful
extraction, one chosen target) and a watched vault-wide link graph. Within
this design: re-serializing canvases instead of in-place replacement was
rejected because duplicate keys would let raw names through when nothing
scrubs; the canvas is parsed with `yaml` (already screened), unique keys
required, and must equal `JSON.parse`'s result or the canvas is denied
(R9).

## Verification

| Requirement | Evidence |
| --- | --- |
| R8 extraction and matching | table tests per row above; property test: every `[[`...`]]` in random text is inside a span |
| R8, R10, R45, R51 | paired vaults differing only in denied link targets: byte-identical `read`, `search`, `edit` answers and revisions |
| R36 | revision of an unscrubbed file unchanged; of a scrubbed one equal across paired vaults |
| R49 | paired vaults differing only in unlinked attachments: identical `list`, `search`, `read` |
| R49 canvas | canvas fixture with each node kind |
| R9 | facts probe failure scrubs; malformed or duplicate-key canvas denied |
| cost | `npm run bench` extended: warm `read` of a 50-link note, list of an attachment folder at 10k notes |

Independent review by another model family before acceptance.

## Open questions

Owner questions 1 to 5 in the planning report; each has a recommended
default this design already follows.
