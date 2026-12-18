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
yields a span (start, end), one linkpath, an optional subpath, its kind,
and a `rendered` flag: false when the hit lies in a fenced or indented code
block, a code span, a `%%` comment or an HTML comment, or when the scanner
cannot tell (fail closed: an unrendered hit never opens the R49 gate).

| Kind | Syntax found | Linkpath and subpath | Span replaced |
| --- | --- | --- | --- |
| Wikilink, embed | `[[...]]`, `![[...]]` on one line | text before the first `#` or `\|` (a `\` ending it, from a table's `\|`, dropped); subpath from that `#` to the `\|` | whole construct, display text included |
| Markdown link, image | `[text](dest "title")`, `![...](...)`, text over several lines and nested brackets | `<dest>`, or a bare dest with balanced parentheses, or up to the line's closing `)` when it holds spaces; entity then backslash decoding, then split at the first `#`, then percent decoding of each part (raw text when it fails) | from the matching `[` (searched back to a blank line) to `)`; from `](` when no `[` matches |
| Reference definition | `[label]: dest` after any run of container markers (`>`, `-`, `+`, `*`, or one to nine digits then `.` or `)`, any start number, CommonMark 0.31.2 section 5.2) and indentation, dest on the same or next line | dest, as above; label normalized (case fold, whitespace collapsed) | the definition, title included |
| Reference use | `[text][label]`, `[label][]`, `[label]` whose label some definition in the file uses | the definition's | the whole use, text included |
| HTML attribute | `href`, `src`, `srcset` (each item), `data`, `poster`, `background`, `xlink:href`, quoted or not, inside `<...>` | the value, as a Markdown dest | the value |
| Vault URL | `obsidian://...?file=` or `path=` anywhere; `file:` URLs | `file` decoded; `path` and `file:` made root-relative when inside the root | the URL |
| Canvas file node | `file` with optional `subpath` | `file` as a vault path; `subpath` | `file` and `subpath` string values together |
| Canvas group | `background` | the value as a vault path | the string value |
| Canvas text, link | `text` scanned as Markdown; `url` as a vault URL | as above | the scrubbed string value |

- A Markdown destination has one reading: entity and backslash decoding
  give the destination CommonMark puts in `href` (sections 2.4, 2.5), its
  first `#` starts the fragment, and `%23` stays part of the path until
  percent decoding. Where Obsidian reads it otherwise, residual N1 applies.
  One reading keeps resolution a single winner, so no hidden file can
  outrank a witness through a second reading.
- A reference use whose label matches a scrubbed definition is scrubbed;
  with several definitions of one label, the use is scrubbed if any is.
- For R49 a reference counts only as a rendered use bound to the label's
  first definition in the file, when that definition is rendered and
  certainly valid: at the start of the file or its container, or after a
  blank line, a heading, a thematic break or another definition (a
  definition cannot interrupt a paragraph, CommonMark example 213), with no
  earlier definition of the label, valid or not. An unused, shadowed,
  unsure or code-only definition never witnesses.
- HTML attributes and vault URLs are scrubbed but never witness, since
  Obsidian's link and embed caches document only wikilinks and Markdown
  links (`EmbedCache`, `LinkCache`, `obsidian.d.ts` 4222-4232, 5543-5553;
  that HTML is excluded is inferred).
- A destination with another URL scheme (`https:`, `mailto:`; a scheme of
  at least two characters) is external and kept. A subpath-only link
  (`[[#Heading]]`, `[](#x)`) targets its own file and is kept.
- Canvas string values are replaced as whole JSON string tokens with
  `JSON.stringify` of the scrubbed value, so the served canvas stays valid
  JSON and every other byte is kept.

### Resolving a link to one file

`resolve(link, source, set)` is a pure function: the best match for the
link among the paths in `set`, or none. Steps, in order:

1. Canvas `file` and `background`, `obsidian://` `path` and `file:` URLs:
   the exact NFC vault path (`L` with a leading `/` removed), no lowercase
   match and no `.md` fallback, since each names one file by its path
   (JSON Canvas: "the path to the file").
2. A linkpath starting with `./` or `../`: relative to the source's folder
   only (climbing above the root matches nothing).
3. A linkpath starting with `/`: vault path only.
4. Otherwise: relative to the source's folder; then vault path; then the
   files whose path ends with `/` + `L`, fewest segments first, then code
   unit order.

In steps 2 to 4, within a step, the exact NFC path comes before a
lowercase match (`toLowerCase` of NFC, not the search fold of
`view/fold.ts`, which equates `ß` and `ss` and drops U+FE0F), and the
linkpath `L` before `L + ".md"` (tried only when `L` does not end in
`.md`).

Order and tie-break follow the API example where it speaks and are
otherwise this design's own (inferred); where they differ from Obsidian,
see residual N1. A bare alias is a linkpath like any other: kept only if a
file by that name is available, and it opens no gate by alias.

### Availability (R8)

- The caller's sets: `listable` holds what `list` would show with R49
  off: the walk's candidates (`Vault.candidates`: no dot folders, only
  allowlisted types) that `Vault.get` judges servable (within `fileBytes`,
  valid UTF-8 for text types, and for a canvas the parse check below:
  the same verdict `list`, `search` and `read` use, `vault.ts:54-79`,
  `caller-view.ts:142`) and whose `list` the access rules allow;
  `available` holds the listable files that pass R49 below. A file absent
  from `list`, `search` and `read`, such as a malformed canvas, never wins
  a lookup, so it cannot shadow a later match either way.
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
  chains are not followed (owner question W36); see residual N11.
- Writer authority: a caller that may `create` a note outside the
  attachment folders, or `edit` (including append) any witness, can add a
  rendered link and so open the gate for any attachment the rules let it
  list. R49 then protects attachments only from callers without such a
  write right. Documentation and narrower operator rules do not reduce
  this where the configuration grants both rights (residual N7, owner
  question W34).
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
- Shortcut: a rendered link in a witness the caller reads never needs the
  scan. If its `listable` winner is an attachment, that note witnesses it,
  so it is also the `available` winner; otherwise R49 does not touch the
  winner. The answer is the same whatever hidden files exist.

### Witness scan, bounds and freshness

- Two kinds of bound. A bound whose answer the caller sees (`searchFiles`,
  `searchBytes`) is charged only quantities fixed by the caller's view,
  so it cannot tell hidden state. Work on hidden files is bounded by the
  deadline and one internal entry budget, and shows only as timing (N3)
  or, past the budget, as a limit answer (N12).
- Directory buffering: `heldEntries` (`fd.ts:147-157`) reads a whole
  folder and sorts it before yielding its first entry. Every walk in a
  request charges each entry as `opendir` returns it, dot entries and
  special files included, to one request budget of 1,000,000 entries and
  64 MiB of entry names (UTF-8), checked before the entry is buffered;
  past either the listing stops and the request ends with the
  search-limit answer (N12). Buffered entries and the sort are so bounded
  per request, whatever one folder holds (owner question W83).
- Per request, built lazily once: a fresh walk, shared with `search`'s
  own and charged to that budget; over the walked paths, without any
  decision, an exact map, a lowercase map and suffix buckets (each segment suffix, exact and
  lowercase), O(sum of path depths) entries, at most the entry budget
  times the deepest path. A bucket's winner within a set is found by deciding its
  members in tie-break order until one is in the set, once per request
  per set, so bucket visits total at most the sum of path depths per set,
  and each file's listability and availability are decided at most once.
- When the scan runs: whenever R49 is on and the request's path or folder
  is in, or contains, an attachment folder by its globs (`list` of the
  root, a `search` whose scope meets one, any request naming a path under
  one), before the target is opened or the folder walked. The trigger is
  the path, never what exists, so a missing attachment and an existing
  unlinked one meet the same scan and the same bounds: both answer
  missing, or both the same limit answer.
- Links trigger it by form, also never by what exists. Every link a
  served or searched file holds outside the shortcut (a link in code or a
  comment, any link in a canvas or in a note inside an attachment
  folder) triggers the scan when its form can
  reach an attachment folder: a relative or vault path whose resolved
  path, or that path plus `.md`, is under an attachment glob, or a
  linkpath that can reach the suffix step (no leading `./`, `../` or `/`,
  not a canvas `file` or `background`, `obsidian://` `path` or `file:`
  URL). A basename-only link outside a witness therefore always triggers
  the scan while R49 is on, whether or not a file by that name exists,
  so the limit answer tells nothing hidden; the price is a scan on such
  files (N13).
- Charge: each witness counts one file toward `searchFiles` and toward
  `searchBytes` its size as if every link span in it were scrubbed (disk
  size, minus each span's length, plus the fixed text's length per span),
  taken from its link facts, cached or not. That equals what the served
  text would be with every link scrubbed, a function of the caller's view,
  so a hidden link's length moves no bound. The counters are the request's
  (a search charges its own files and the scan's).
- Opens run `OPEN_CONCURRENCY` (16, `view/ahead.ts:6`) at a time; none
  starts after the deadline, so outstanding work is at most 16 opens of at
  most `fileBytes` each. Exceeding a bound or the deadline ends the request
  with the search-limit or time-limit answer and memoizes nothing. The
  scan records, per attachment, its witnesses in path order.
- Link facts (spans, linkpaths, subpaths, rendered flags) are a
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
- Access-time recheck (constitution: checked "at the moment of access"):
  after the response's bytes are read and before they are returned, and
  before an `edit`, move or `delete` of an attachment calls the writer,
  every attachment the response relies on (the target, and each kept
  link whose winner is an attachment) has its first recorded witness
  rechecked. Its `read` decision is always redone, with the rules in
  force and a fresh coverage probe (`FactStore.coverage`, which re-stats
  every `.gitattributes`, info/attributes, config and index input on
  each call, `facts.ts:483-500` and `636-661`; never the request's
  `known` coverage, `access.ts:6`), so a policy input changed with the
  note untouched is seen. Its link facts are re-extracted when its stat
  through `Vault.stat` (or a re-read without it) changed. If it no longer
  witnesses that attachment, the
  attachment is unavailable for the rest of the request: a target answers
  missing, a link is scrubbed. A note read as its own witness needs no
  recheck: its witness bytes are the bytes served. The window left is the
  one between the recheck and the reply or rename, the same window the
  writer's revision recheck leaves (`writer.ts:273-276`; residual N6).
- A write computes its served revision against the prospective vault:
  the walk's path set with the created or moved-to path added and the
  moved-from or deleted path removed, and the scan's record for the
  written note replaced by the links of the new bytes. A new note's
  explicit link to itself, or to a file it moves next to, then resolves as
  a reread resolves it, and a write that adds or removes the only witness
  of an attachment returns the revision a reread returns.

### The fixed text

Every scrubbed span becomes `{unavailable link}` followed by the line
breaks the span held, so line numbers match the file on disk. Braces form
no Markdown or wikilink syntax, so the text never becomes a link (owner
question W37). Facts are computed from the disk bytes, so a replacement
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
  availability; its audit `bytes` is their served size. The view computes
  the new bytes from the bytes it read, resolves their links and the
  served revision before it calls the writer; the writer's change callback
  returns those bytes once its revision check has proven the file
  unchanged. So every bound and the deadline are met before the commit:
  past one, the write answers the limit and changes nothing; after the
  commit only the hash remains, which cannot fail. A later change of a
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
| `fileBytes` checks on read and edit | disk size | N5 |
| witness scan charge | size with every link scrubbed | none known |
| missing versus existing unlinked attachment | scan triggered by path, same bounds | timing only, N3 |
| walk past the entry budget | search-limit answer | N12, owner question W83 |
| basename-only link outside a witness | scan triggered by form, same bounds | N13 |
| errors, audit | fixed messages; hidden paths hashed | none known |
| `explain`, `audit --as` | local operator CLIs; show R49 and the witness | operator-only by design (R64) |
| `dry-run` | caller-independent; R49 counts per glob | documented |
| timing and deadline | hidden work can slow a request or end it at the deadline | N3 |
| create or upload onto a hidden attachment's name; folder move or delete holding one | "exists" or folder refusal | already documented (R34) |
| resolution differs from Obsidian | own order and tie-break | N1 |
| witness freshness within a request | access-time recheck of relied-on witnesses | N6 |
| a writer adds a link to a guessed attachment name, in a note it creates or edits | gate opens for that name | N7, owner question W34 |
| `.txt`, `.json`, svg, html, PDF, Office files | not scrubbed (R8 covers Markdown, R49 canvas) | owner question W38 |
| prose or a property naming a file without link syntax | not a link | out of scope; no parser can find it |

Narrowed claims, each a residual risk:

| ID | Claim narrowed | Inherent | Residual |
| --- | --- | --- | --- |
| N1 | R49 follows Obsidian's target: where Obsidian's undocumented order or tie-break picks another same-named file, or its target is hidden by the rules and a suffix match is listable, the gate opens for the file this design picks, which the rules already allow; R8 keeps a link naming only a listable file's path | 3×3=9 | 2×2=4 |
| N3 | R10 on timing (R54): a target whose path decision is not final is opened for facts, a missing one is not; hidden work can push a request past `timeMs`. Same class as plan backlog item 7. TASK-008 records denied-versus-missing timing evidence (owner question W80) | 2×3=6 | 2×2=4 |
| N5 | R10 on size: `fileBytes` checks use disk size, so a hidden link's length can flip a too-large answer near the bound | 2×2=4 | 2×1=2 |
| N6 | R49 at access time: a witness changed between its recheck and the reply or rename still counts | 2×2=4 | 2×1=2 |
| N7 | R49 against writers: a caller with `create` outside the attachment folders, or `edit` on any witness, opens the gate for any attachment the rules let it list; operator rules that withhold those rights remove it, documentation does not | 4×3=12 | 4×3=12 where both rights are granted, else 0 (W34 option a) |
| N8 | revision: changes when the file changes, a hidden link included, a one-bit change signal | 2×3=6 | 2×2=4 |
| N9 | over-scrubbing: link syntax in code examples with unavailable targets is replaced | 2×3=6 | 2×3=6 |
| N10 | bare aliases: scrubbed unless a file by that name is available | 1×3=3 | 1×3=3 |
| N11 | chains: R49 servable files reached only through another attachment stay hidden | 2×2=4 | 2×2=4 |
| N12 | R10 on vault size: a walk past the entry budget answers the search limit, which counts hidden files too (owner questions W82, W83) | 2×1=2 | 2×1=2 |
| N13 | R52 on cost: while R49 is on, a basename-only link outside a witness (in a canvas, code, a comment or an attachment-folder note) triggers the full scan even when no attachment is involved, so such a read costs a walk and a witness pass, and near the entry budget answers the search limit | 2×3=6 | 2×2=4 (cached link facts, `Vault.stat`) |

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
| R8 extraction | table tests per row, definitions after block-quote and list markers (ordered with start numbers `1.`, `2.`, `10)`, `123456789.`; `1234567890.` is not a marker), every reference use form, first-definition witnessing, multi-line and nested text, encoded `#`; property test: every `[[`...`]]` in random text is inside a span |
| R8 resolution | per step: relative and rooted paths, an unservable candidate (malformed canvas, too large, invalid UTF-8) never winning or shadowing, `./`, `../`, case and `.md` collisions, suffix ties, canvas and file URL paths exact only; the `getFirstLinkpathDest` example |
| R8, R10, R45, R51 | paired vaults differing only in hidden targets (denied versus missing), and in hidden link text and length with served text held equal: byte-identical `read`, `search` (both sides of `limit` and `searchBytes`), `list`, cursors, `edit` answers, revisions and audit outcome, reason and bytes |
| R36 | exact digests of served bytes, BOM and non-ASCII cases; revision parity after `create` and `edit` and a reread |
| R49 | per caller: positive and negative witnesses, unrendered links, ambiguous targets, writer-created and writer-edited witnesses, no chains, write sources and destinations, a write adding or removing the only witness; witness revoked between scan and reply or commit, also by a `.gitattributes` change with the note untouched; a new note linking itself returns the reread revision; a basename-only link in a canvas gives the same answer with and without a same-named hidden attachment, also at a bound; paired vaults differing only in unlinked attachments, also with bounds and deadline hit during the scan |
| R49 canvas | each node kind, `file` with `subpath`, encoded strings, valid served JSON, malformed canvas in `read`, `search` and `list` |
| R9 | facts probe failure makes that target unavailable; deadline and bounds end the request |
| R52, R54 | counters of bytes read, parses, bucket visits and decisions; the entry budget hit inside one large folder before its sort; bench: warm and cold `read` of a 50-link note and `list` of an attachment folder at 10,000 notes, and 10,000 attachments with 10 witnesses, expiry, no open after abort; denied-versus-missing timing recorded |

Independent review by another model family before acceptance.

## Open questions

Owner questions W34 to W38 and W80 to W83 in the planning report; each has a
recommended default this design already follows.
