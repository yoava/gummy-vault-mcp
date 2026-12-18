# DES-001 — Link scrubbing and attachment visibility

**Status:** draft

## Requirements

PRD-001 R8 (link scrubbing), R49 (attachments, canvas scrubbing), and what
they constrain: R10 (denied looks missing), R11 (filter before use), R14
(search), R34 (create refusals), R36 (revision from the returned content),
R51 (one caller view), R52 (bounds), R54 (timing evidence), R56 (hidden
content), R9 (fail closed), R45 (paired-vault leak tests). Governing:
ADR-001 (on-demand search, no index), ADR-002 (edit modes, uploads),
ADR-003 (access rules, fact cache, `diff` and `ack`, G7, G10). Proposed:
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
  `read` returns text with a leading BOM removed (`policy/vault.ts:75`,
  `TextDecoder` default) while the revision hashes the bytes with it.
- `edit` matches `old` against the bytes on disk (`write-view.ts:568-578`),
  returns the writer's hash of the new disk bytes (`writer.ts:282`) and
  audits their size (`write-view.ts:233`, `248`).
- `search` charges each file's disk size to `searchBytes`
  (`caller-view.ts:261-262`); `beforeDeadline` stops waiting at the
  deadline but does not cancel the work (`deadline.ts:9-27`).
- Bench, 10,000 notes, 13.6 MiB (`docs/records/verification/TASK-003-bench.md`):
  walk 148 ms; open and judge 118 us per note at 16 concurrent, which reads
  each file whole; content facts 170 us per note cold, 15 us warm; full-scan
  search p50 2.4 s. Default `fileBytes` is 8 MiB (`config.ts:26`), so 10,000
  notes at the cap are 78 GiB.

### How Obsidian links (primary sources)

Obsidian is a works-with client (unofficial, not endorsed). Help pages are
cited from the `obsidianmd/obsidian-help` repository, `en/`, at 50c20c5.

- Formats: wikilink `[[Note]]`, `[[Note.md]]`, and Markdown
  `[text](Note%20name.md)`; Markdown destinations are URL-encoded
  (`Linking notes and files/Internal links.md`).
- `#Heading` (repeatable for subheadings) and `#^block-id` subpaths; `|`
  sets display text; a non-Markdown target needs its extension
  (`[[Figure 1.png]]`); "a string which contains `# | ^ : %% [[ ]]` may
  not work as a link" (same page, line 45). PDF links take
  `#page=N&selection=...` (`PDFs.md`:84); embeds take `|640x480` and
  `#page=N&height=H` (`Embed files.md`).
- Aliases are frontmatter values; choosing one inserts
  `[[Artificial Intelligence|AI]]`, the alias as display text, "rather than
  just using the alias as the link destination (`[[AI]]`)"
  (`Aliases.md`). How a bare `[[AI]]` resolves is not documented.
- Properties: links in text and list properties are quoted `"[[Link]]"`
  (`Properties.md`); `FrontmatterLinkCache` (obsidian-api `obsidian.d.ts`
  at 3dd534d, identical to master on 2026-12-18, lines 4878-4888).
- Resolution: `getFirstLinkpathDest(linkpath, sourcePath)` returns "the
  best match", the source path "used to resolve relative links"; its
  example `('foo/bar', 'baz/qux.md')` returns `baz/foo/bar.md` or
  `some/other/path/foo/bar.md` (`obsidian.d.ts` 6460-6472). Generated links
  use the file name when unique, else the full path (`fileToLinktext`,
  6491-6505). The "New link format" setting chooses which link Obsidian
  inserts when it generates one (shortest, relative, absolute;
  `User interface/Settings.md`:214-220); it does not change resolution. The
  tie-break among several matches, the order of relative, absolute and
  suffix matching, case handling and the `.md` fallback are not documented.
- Parsed reference kinds: `[[x]]`, `[[x|y]]`, `[y](x)` links; `![[x]]`,
  `![y](x)` embeds (`obsidian.d.ts` 4222-4232, 5543-5553); reference links
  `[google]` with `[google]: https://google.com` (`ReferenceLinkCache`,
  2446-2453, 7740-7760).
- Markdown: CommonMark and GFM (`Obsidian Flavored Markdown.md`). CommonMark
  0.31.2: backslash escapes and entity references apply inside link
  destinations (sections 2.4, 2.5); a reference definition may sit inside a
  block quote and still define the label (example 218); full `[t][l]`,
  collapsed `[l][]` and shortcut `[l]` references use a definition, labels
  matched case-insensitively with whitespace collapsed, the first
  definition winning (section 4.7, 6.3).
- Canvas (JSON Canvas 1.0, `spec/1.0.md` in `obsidianmd/jsoncanvas`): file
  nodes `file` ("the path to the file within the system") and optional
  `subpath` ("always starts with a `#`"); group nodes `background` (image
  path); text nodes `text` (Markdown); link nodes `url`.

## Proposed design

### What counts as a link

A lexical scan over the whole decoded text, frontmatter, code, comments
and HTML included, finds a superset of what any renderer links. Each hit
yields a span (start, end), one or two linkpath interpretations, an
optional subpath, its kind, and a `rendered` flag: false when the hit lies
in a fenced or indented code block, a code span, a `%%` comment or an HTML
comment, or when the scanner cannot tell (fail closed: an unrendered hit
never opens the R49 gate).

| Kind | Syntax found | Linkpath and subpath | Span replaced |
| --- | --- | --- | --- |
| Wikilink, embed | `[[...]]`, `![[...]]` on one line | text before the first `#` or `\|` (a `\` ending it, from a table's `\|`, dropped); subpath from that `#` to the `\|` | whole construct, display text included |
| Markdown link, image | `[text](dest "title")`, `![...](...)`, text over several lines and nested brackets | `<dest>`, or a bare dest with balanced parentheses, or up to the line's closing `)` when it holds spaces; entity then backslash decoding, then split at the first `#`, then percent decoding of each part (raw text when it fails) | from the matching `[` (searched back to a blank line) to `)`; from `](` when no `[` matches |
| Reference definition | `[label]: dest` after any block-quote markers (`>`) and indentation, dest on the same or next line | dest, as above; label normalized (case fold, whitespace collapsed) | the definition, title included |
| Reference use | `[text][label]`, `[label][]`, `[label]` whose label some definition in the file uses | the definition's | the whole use, text included |
| HTML attribute | `href`, `src`, `srcset` (each item), `data`, `poster`, `background`, `xlink:href`, quoted or not, inside `<...>` | the value, as a Markdown dest | the value |
| Vault URL | `obsidian://...?file=` or `path=` anywhere; `file:` URLs | `file` decoded; `path` and `file:` made root-relative when inside the root | the URL |
| Canvas file node | `file` with optional `subpath` | `file` as a vault path; `subpath` | `file` and `subpath` string values together |
| Canvas group | `background` | the value as a vault path | the string value |
| Canvas text, link | `text` scanned as Markdown; `url` as a vault URL | as above | the scrubbed string value |

- A destination whose `#` was encoded (`%23`, `&#35;`, `\#`) has two
  interpretations, split before and after decoding. The link is kept only
  if both are kept, and opens the R49 gate only for an attachment both
  resolve to.
- A reference use whose label matches a scrubbed definition is scrubbed;
  with several definitions of one label, the use is scrubbed if any is.
- A destination with another URL scheme (`https:`, `mailto:`; a scheme of
  at least two characters) is external and kept. A subpath-only link
  (`[[#Heading]]`, `[](#x)`) targets its own file and is kept.
- Canvas string values are replaced as whole JSON string tokens with
  `JSON.stringify` of the scrubbed value, so the served canvas stays valid
  JSON and every other byte is kept.

### Resolving a link to one file

`resolve(link, source, set)` is a pure function: the best match for the
link among the paths in `set`, or none. Steps, in order; within a step, the
exact NFC path before a lowercase match (`toLowerCase` of NFC, not the
search fold of `view/fold.ts`, which equates `ß` and `ss` and drops
U+FE0F), and the linkpath `L` before `L + ".md"` (tried only when `L` does
not end in `.md`):

1. Canvas `file` and `background`, `obsidian://` `path` and `file:` URLs:
   vault path only (`L` with a leading `/` removed).
2. A linkpath starting with `./` or `../`: relative to the source's folder
   only (climbing above the root matches nothing).
3. A linkpath starting with `/`: vault path only.
4. Otherwise: relative to the source's folder; then vault path; then the
   files whose path ends with `/` + `L`, fewest segments first, then code
   unit order.

Order and tie-break follow the API example where it speaks and are
otherwise this design's own (inferred); where they differ from Obsidian,
see residual N1. A bare alias is a linkpath like any other: kept only if a
file by that name is available, and it opens no gate by alias.

### Availability (R8)

- The caller's sets: `listable` holds the walk's candidates
  (`Vault.candidates`: no dot folders, only allowlisted types) whose `list`
  the access rules allow; `available` holds the listable files that pass
  R49 below.
- A link is kept if and only if `resolve(link, source, available)` returns
  a file, and, when the link has a subpath, the caller may `read` that file;
  otherwise its span is replaced. A failed read check does not fall back to
  another match. Whether a subpath's heading, block or page exists is not
  checked: the caller can read the target and see.
- Kept or scrubbed is a function of the note's text and the caller's view
  only. A file outside `available` never takes part, so a denied, missing,
  excluded or out-of-grant target scrub alike (R10), and adding a hidden
  file changes no answer. A link is resolved among available files only,
  never by a vault-wide winner, which would let a hidden duplicate turn a
  kept link into a scrubbed one.
- A failed facts probe for a file makes that file unavailable for the
  request (R9). A bound or the deadline ends the whole request with its
  limit answer, never a partly scrubbed text.

### Attachment visibility (R49)

- Configuration: `attachments`, a list of gitignore globs (as `path`
  selectors) naming attachment folders; absent or empty turns R49 off. Any
  change other than adding a glob is a widening for `diff` and the reload
  `ack` (ADR-003); the baseline with no accepted state is an empty list.
- A witness note is a Markdown note outside every attachment folder that
  the caller may `read`. A file under an attachment folder passes R49 for
  the caller if and only if some witness holds a rendered link `L` with
  `resolve(L, witness, listable) = file`. Only rendered links count; links
  in code or comments still get scrubbed but never open the gate.
- R49 is a necessary condition ("only if"), so this design narrows it: a
  note inside an attachment folder and a canvas are never witnesses, so
  chains are not followed (owner question 3); see residual N11.
- Witness resolution runs over `listable`, R49 ignored, which removes the
  recursion. It stays R10-safe: a file outside `listable` never takes
  part; a listable attachment that wins some witness link passes R49
  itself, and one that wins none changes no winner. So a file hidden from
  the caller cannot change any other file's visibility.
- The gate applies before anything counts or shows a file: before a folder
  entry is shown (`caller-view.ts:113-127`: a folder becomes visible
  through a listable descendant), before a cursor is issued, before a
  search counter advances, and to search name hits, `read`, link
  availability, and existing-file write targets: `edit`, a move source,
  `delete`, and the hidden-file check of a folder move or delete (a refusal
  R34 already documents). A create, upload or move destination is checked
  by the rules alone, since no file exists there; this keeps ADR-002's
  upload-then-embed flow working. A create onto an existing hidden
  attachment answers "exists" (R34).
- Shortcut: when the caller reads a witness, each rendered link in it whose
  `listable` winner is an attachment needs no scan, since that note itself
  is the witness, and that winner is also the `available` winner. The scan
  runs only for a remaining link or path in an attachment folder.

### Witness scan, bounds and freshness

- Per request, built lazily once: a fresh walk; over the caller's
  `listable` paths an exact map, a lowercase map and suffix buckets (each
  segment suffix, exact and lowercase), O(sum of path depths) entries. A
  bucket's winner within a set is computed once per request, so bucket
  visits total at most the sum of path depths per set, and each file's
  availability is decided at most once.
- Scan of witnesses, only when R49 is on and the request needs it: each
  witness counts one file toward `searchFiles` and its stat size toward
  `searchBytes`, in the request's shared counters (a search request
  charges both its own files and the scan's), whether its link facts are
  cached or not, so the charge depends on the vault and the caller only.
  Opens run `OPEN_CONCURRENCY` (16, `view/ahead.ts:6`) at a time; none
  starts after the deadline, so outstanding work is at most 16 opens of at
  most `fileBytes` each. Exceeding a bound or the deadline ends the request
  with the search-limit or time-limit answer and memoizes nothing. Request
  maps hold at most one entry per walked path plus one per distinct link
  interpretation, so they are bounded by `searchFiles` and `searchBytes`.
- Link facts (spans, interpretations, subpaths, rendered flags) are a
  content fact: cached per path in the `FactStore` LRU, bounded by entries
  and bytes, keyed by the stat ADR-003 uses, read through `Vault.get` and
  `readChecked` (`resolver.ts:131-160`: descriptor stat before and after
  the read), not cached for a racy file or a short read
  (`facts.ts:462-473`), and kept across a rules reload since they hold no
  decision. An external rewrite, rename or delete between requests shows in
  the fresh walk and the stat.
- A warm scan still reads each witness whole unless a stat-only open is
  available: `Vault.stat` (open through the resolver, descriptor `fstat`,
  the same one-link and path check, no read). With it, a warm scan costs a
  walk plus one open and stat per witness (owner question W81).
- Within a request a witness holds from the scan until the response: a
  witness edited, removed or made unreadable after the scan still counts
  for that request's serve or commit (residual N6). The writer rechecks
  only the edited file's bytes (`writer.ts:264-273`); no witness is
  rechecked at commit.

### The fixed text

Every scrubbed span becomes `{unavailable link}` followed by the line
breaks the span held, so line numbers match the file on disk. Braces form
no Markdown or wikilink syntax, so the text never becomes a link (owner
question 4). Facts are computed from the disk bytes, so a replacement
inside frontmatter changes no decision.

### What each surface returns

- `read`: the scrubbed text of Markdown and canvas files; other types
  unchanged.
- `search`: no index, as now (ADR-001). Content matching, hit counts,
  `limit`, snippets and the `searchBytes` charge use the served text of
  each file, so a hidden link's length never moves a search across its
  bound; a file found only by name is charged its disk size, as today.
  Name hits and counters apply the R49 gate first.
- `list`: R49 gate before an entry, a folder's visibility or a cursor.
- `revision`: SHA-256 of the served bytes: the disk bytes with each
  scrubbed span spliced at byte offsets, a leading BOM kept although `text`
  omits it. Unscrubbed files keep today's value.
- `edit`: the view reads the file, builds the served view and checks the
  caller's revision against it; a mismatch answers `conflict`, whether the
  file or an availability changed. It then hands the writer the SHA-256 of
  the disk bytes it read, so the writer's checks before and after the
  change (`writer.ts:264`, `273`) answer `conflict` for a change on disk in
  flight (audit reason `conflict-in-flight`). `old` is counted in the
  served text: exactly one occurrence, not overlapping a scrubbed span,
  mapped back to disk offsets. `content` (whole replace) is refused on a
  file with a scrubbed span, since it would delete links the caller cannot
  see; `append` is unchanged. Canvas files with a scrubbed span refuse
  every edit mode.
- Every write that returns a revision (`create`, upload, `edit`) returns
  the served revision of the committed bytes, scrubbed with the request's
  availability; its audit `bytes` is their served size. A later change of a
  link target's availability changes the served revision, so the next edit
  answers `conflict` and the caller rereads.
- `move`, `delete`: unchanged, apart from the R49 gate above.
- Errors: no message names a link target; resolution never throws to the
  caller.
- Audit: a direct request for a file R49 hides records its path only as
  the keyed hash (`trail.hidden`, `tools.ts:188`), like any hidden file;
  the outcome and reason are those of a missing file. A witness never
  enters an audit record, log line or response.
- `explain --as P` and `audit --as P`: local operator CLIs (ADR-003); they
  show the R49 result and, for `explain`, the first witness and its link.
  Their effective decision equals the MCP outcome for the same caller,
  action and path.
- `dry-run`: caller-independent as now; it does not apply R49 and prints,
  per attachment glob, the number of files it covers, marked as gated per
  caller.

## Places a scrubbed target could still leak

Residuals use impact × probability (1-5 each).

| Surface | Handling | Residual |
| --- | --- | --- |
| `read` text | scrubbed | none known |
| search matches, counts, snippets, line numbers, `searchBytes` | served text, served size | none known |
| `revision` | hash of served bytes | N8 |
| `edit` occurrence answers | counted in the served text | none known |
| `edit` whole replace | refused on scrubbed files | the refusal says the file holds a scrubbed span, which `read` shows anyway |
| list names, folder visibility, cursors | R49 gate first | none known |
| response-size limit | measured on the served value (`tools.ts:104`) | none known |
| `fileBytes` checks on read and edit, witness scan charge | disk size | N5 |
| errors, audit | fixed messages; hidden paths hashed | none known |
| `explain`, `audit --as` | local operator CLIs; show R49 and the witness | operator-only by design (R64) |
| `dry-run` | caller-independent; R49 counts per glob | documented |
| timing and deadline | hidden work can slow a request or end it at the deadline | N3 |
| create or upload onto a hidden attachment's name; folder move or delete holding one | "exists" or folder refusal | already documented (R34) |
| resolution differs from Obsidian | own order and tie-break | N1 |
| witness freshness within a request | scan once per request | N6 |
| a writer embeds a guessed attachment name in a note it can create | gate opens for that name | N7, owner question 1 |
| `.txt`, `.json`, svg, html, PDF, Office files | not scrubbed (R8 covers Markdown, R49 canvas) | owner question 5 |
| prose or a property naming a file without link syntax | not a link | out of scope; no parser can find it |

Narrowed claims, each a residual risk:

| ID | Claim narrowed | Inherent | Residual |
| --- | --- | --- | --- |
| N1 | R49 follows Obsidian's target: where Obsidian's undocumented order or tie-break picks another same-named file, or its target is hidden by the rules and a suffix match is listable, the gate opens for the file this design picks, which the rules already allow; R8 keeps a link naming only a listable file's path | 3×3=9 | 2×2=4 |
| N3 | R10 on timing (R54): a target whose path decision is not final is opened for facts, a missing one is not; hidden work can push a request past `timeMs`. Same class as plan backlog item 7. TASK-008 records denied-versus-missing timing evidence (owner question W80) | 2×3=6 | 2×2=4 |
| N5 | R10 on size: `fileBytes` checks and the witness charge use disk size, so a hidden link's length can flip a too-large or limit answer near the bound | 2×2=4 | 2×1=2 |
| N6 | R49 at commit: a witness removed during a request still counts for that request | 2×2=4 | 2×2=4 |
| N7 | R49 against writers: a caller with create can make a note that opens the gate for an attachment the rules already allow it | 4×3=12 | 4×2=8 |
| N8 | revision: changes when the file changes, a hidden link included, a one-bit change signal | 2×3=6 | 2×2=4 |
| N9 | over-scrubbing: link syntax in code examples with unavailable targets is replaced | 2×3=6 | 2×3=6 |
| N10 | bare aliases: scrubbed unless a file by that name is available | 1×3=3 | 1×3=3 |
| N11 | chains: R49 servable files reached only through another attachment stay hidden | 2×2=4 | 2×2=4 |

## ADR

Needed under AGENTS.md section 3: `attachments` and its widening rule
become public configuration contract (R64 lists widenings), the documented
revision contract changes (`README.md:132`), and a link cache is
load-bearing structure. No new dependency. Draft:
[ADR-005](../adr/ADR-005-link-scrubbing.md).

## Architecture rules

- `src/links/` has one job: find links in text and resolve them against a
  set of paths. Pure, no I/O, no policy import (guard: an import-boundary
  test like `test-isolation.test.ts`).
- Only the views decide sets and availability; `src/links/` never sees a
  caller.
- Every file opened for resolution or R49 goes through `Vault.get` or
  `Vault.stat` (R1).

## Data and security

No new persisted data. The link cache holds linkpaths from vault files in
memory, like content facts; it is never returned and never audited.

## Rollout and rollback

Scrubbing is always on (R8). `attachments` defaults off. Revision values
change only for files with scrubbed spans, so a client holding an older
revision of such a file gets one conflict and rereads. Rollback is a
revert; nothing is stored.

## Alternatives

ADR-005 compares the parser-based design (CommonMark library,
render-faithful extraction), a watched vault-wide link graph, and three
resolution rules (every match, a vault-wide winner, a winner among the
caller's files). Within this design: re-serializing canvases instead of
replacing string tokens was rejected because duplicate keys would let raw
names through when nothing scrubs; the canvas is parsed with `yaml`
(already screened), unique keys required, and must equal `JSON.parse`'s
result or the canvas is unavailable on every surface (R9), a content fact
like any other.

## Verification

| Requirement | Evidence |
| --- | --- |
| R8 extraction | table tests per row, block-quoted definitions, every reference use form, multi-line and nested text, encoded `#`; property test: every `[[`...`]]` in random text is inside a span |
| R8 resolution | per step: relative and rooted paths, `./`, `../`, case and `.md` collisions, suffix ties; the `getFirstLinkpathDest` example |
| R8, R10, R45, R51 | paired vaults differing only in hidden targets (denied versus missing), and in hidden link text and length with served text held equal: byte-identical `read`, `search` (both sides of `limit` and `searchBytes`), `list`, cursors, `edit` answers, revisions and audit outcome, reason and bytes |
| R36 | exact digests of served bytes, BOM and non-ASCII cases; revision parity after `create` and `edit` and a reread |
| R49 | per caller: positive and negative witnesses, unrendered links, ambiguous targets, writer-created witnesses, no chains, write sources and destinations; paired vaults differing only in unlinked attachments |
| R49 canvas | each node kind, `file` with `subpath`, encoded strings, valid served JSON, malformed canvas in `read`, `search` and `list` |
| R9 | facts probe failure makes that target unavailable; deadline and bounds end the request |
| R52, R54 | counters of bytes read, parses, bucket visits and decisions; bench: warm and cold `read` of a 50-link note and `list` of an attachment folder at 10,000 notes, expiry, no open after abort; denied-versus-missing timing recorded |

Independent review by another model family before acceptance.

## Open questions

Owner questions 1 to 5, W80 and W81 in the planning report; each has a
recommended default this design already follows.
