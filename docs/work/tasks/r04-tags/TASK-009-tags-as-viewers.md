---
status: active
release: r04-tags
number: 009
size: M
prd: PRD-001.R7, R62
---

# TASK-009 — Read tags as viewers read them

## Spec

Plan backlog item 4 (0.2.0 Codex review A6): `inlineTags`
(`src/policy/facts.ts`) counts every `#tag` in the body, code included.
A limit or deny over `not` a tag (keep only notes tagged `public`) then
misses a note whose `#public` sits only in a code block: the server sees
the tag, a viewer does not. Governing: PRD-001 R7 and R62 (tag selector;
a fact that cannot be evaluated makes every limit and deny using it
match); ADR-003 (facts are three-valued, unknown matches a limit or deny,
never an allow; `not unknown` is unknown; content selectors are refused
in allows).

Primary sources, read 2026-12-18:

- Obsidian Help, Tags (`https://obsidian.md/help/tags`): letters,
  numbers, `_`, `-`, `/` for nesting, "commonly accepted Unicode
  characters, including emojis and other symbols"; at least one
  non-numerical character (`#1984` is not a tag); case-insensitive; no
  spaces; "Tags in YAML should always be formatted as a list".
- Obsidian Help, Properties (`https://obsidian.md/help/properties`):
  `tags` is a default property of type List; `tag` is a deprecated alias,
  dropped as a default property in Obsidian 1.9.
- Obsidian Help, Search (`https://obsidian.md/help/plugins/search`):
  "`tag:` ignores matches in code blocks and in non-Markdown content".
- Obsidian Help, Basic formatting syntax (`https://obsidian.md/help/syntax`)
  and Obsidian Flavored Markdown
  (`https://obsidian.md/help/obsidian-flavored-markdown`): code blocks are
  fenced with three or more backticks or tildes, or indented; `%%`
  comments; HTML comments; Markdown is not processed inside HTML
  elements; `\` escapes `#`. Neither page says how tags read inside
  inline code, comments, HTML, math or links.
- CommonMark 0.31.2 (`https://spec.commonmark.org/0.31.2/`): fenced code
  (opener indent, closer, unclosed fence), indented code (cannot
  interrupt a paragraph), code spans, HTML blocks and their end
  conditions, list and block quote containers.

A tag is now sure (a viewer reads it), maybe (a viewer might) or absent.
A `tag` selector is true when a sure tag matches, unknown when only a
maybe tag matches, false otherwise; so a construct no source settles makes
a `tag` deny and a `not tag` limit both match (fail closed).

Guarantees, which bound every choice below (W88 default; the choices
alone did not converge over six review rounds):

1. No dropped tag. A separate pass reads every `#` run in the body,
   ignoring context (code, HTML, math, comments, links) and emphasis: its
   tag characters, the part before its first unsure character (the choice
   on punctuation below), and the part before each underscore, whatever
   surrounds it (emphasis may end the tag there). Each one the scanner does not call
   sure is maybe. A note that still starts with a byte order mark after
   decoding strips one (Obsidian strips a second) has unknown properties
   and tags.
2. Sure only where the scanner is proven. A note whose body holds any of
   these constructs, wherever it sits (code included), has no sure body
   tag; its frontmatter tags are unaffected. Each is a construct a review
   found a misread in:
   - a table delimiter row: only `|`, `-`, `:`, whitespace and container
     markers, with a `-`, and a `|` on it or the line before (adversary 5
     finding 1);
   - a footnote definition, a line starting `[^` after its containers
     (finding 5, T8c, T8d);
   - a link reference definition, as the choices below define it (T3,
     T3a, T8, T8a to T8f, FR2-4);
   - an HTML block start, a line starting `<` and a letter, `/`, `!` or
     `?` after its containers (T7a, finding 5); any `<!--` (finding 8,
     T10); inline HTML with a quote after it on its line or a later one
     before an empty line (finding 9);
   - a fence line with a list marker in its prefix, an indented fence line
     once a list marker came, or a fence line with no quote marker right
     after a line, since the last blank one, with a list or quote marker
     (findings 3, 6, 7, FR2-3, FR3-4);
   - `$$` and `%%` anywhere (finding 3, T10, T10a, FR4-1);
   - an underscore beside a non-ASCII character: Obsidian's flanking test
     takes it for no letter or number, CommonMark may not (Codex review of
     4fcf9b7, finding 1);
   - a tab, or whitespace other than a space or tab, after a list or quote
     marker or a task box (findings 4 and 10, FR3-5; Codex review of
     4fcf9b7, finding 3).

Choices made where the sources are silent, each fail closed:

- Code blocks: only a closed top-level fence (opener at most 3 spaces
  indented, no container prefix, every line at least as indented as the
  opener) holds no tag (Search page); guarantee 1 still keeps its tags
  maybe, and text after its closer may be sure. An unclosed fence, a fence inside a
  block quote or list prefix (a task box included), a fence closer
  holding a list marker (it opens the new item's fence), and a possibly indented code block give
  maybe tags. A backtick run with a backtick after it on its line (no
  fence in CommonMark, maybe one in another viewer) makes every later
  tag maybe.
- Inline code, `%%` comments, HTML comments, blocks and inline elements,
  `$` math, wikilinks and link destinations, a `\` before a backtick: the
  line's tags are maybe. A tag in an image's text or a reference link's
  label (`![` or `][` to its matching `]`; Obsidian reads none there) is
  maybe, and one left open carries to the next line. A tag in a
  callout's type (`[!` to its `]` after the line's containers) is maybe.
  An empty wikilink
  `[[]]`, or one holding another `[[`, runs to the line end (Obsidian may
  pair a `[[` with a later `]]`). A link destination holding a quote, `(`, `<` or
  `\` before its first `)` may hold a title that `)` does not close: it
  runs to the line end, and the lines after it up to an empty line are
  maybe (quote counts cannot tell where a title ends).
- An underscore run in a tag at its end or before a character other than
  an ASCII letter or digit may close emphasis, where Obsidian ends the tag
  (`_a #x_` and `_ #x_é` tag `x`): the tag is maybe (and, by guarantee 1,
  the part before every underscore).
  After two or more underscores earlier in the paragraph, Obsidian may
  end a tag inside any run of two or more (`__ #x__a` tags `x`): the tag
  and each such part are maybe.
- A possible indented code block: four columns after block quote
  markers, or five (or a tab) after a list marker or a task box (one
  counting only after one to four spaces), at any nesting of quotes and
  list items. After a paragraph line only plain
  indentation continues the paragraph; a list or quote marker on the
  line, or a quote marker on any line since the last blank line (Obsidian
  reads code after a quote line and its lazy lines), still makes it
  possible code; so does an indented line whose own list or quote
  markers lead to code, once a list marker came anywhere before (a list
  item takes the indentation).
- A `#` after anything other than a space, tab or line start (`**#a**`,
  `(#a)`, `x#a`, `\#a`, a URL fragment) gives a maybe tag. A tag is sure
  only when a space, tab, ASCII punctuation or the line end follows it
  and it holds no general or supplemental punctuation (U+2000-206F,
  U+2E00-2E7F: the zero-width joiner, `‼`); otherwise it and the part
  before that character are maybe (the help's "other symbols" is
  unbounded). A tag whose case fold (R46) differs from lowercasing (`ß`,
  `ﬁ`, final sigma), or that holds U+FE0F (Obsidian keeps it in the tag,
  the fold drops it), is maybe, in the body and in frontmatter. A body with a lone CR has only maybe tags,
  its fenced lines included; a note that opens with `---` and holds a
  lone CR has unknown properties and tags.
- A line ending inside an inline construct that may continue (an HTML
  tag or attribute, a link destination or title, a reference definition
  title, a wikilink, any `$` (inline math may span lines whatever the
  line's count: `$ $`, `#x`, `$`), a `\` before a backtick, a code span
  holding a delimiter that opened before it in the paragraph) makes the following lines maybe up to an
  empty line (Obsidian continues it, and an HTML block, past a line of
  spaces or tabs); after a comment, math or HTML block closes, an indented
  line may be code. A raw HTML start (`<pre`, `<script`, `<style`,
  `<textarea`, `<?`, `<!`) inside an open HTML block makes every later
  tag maybe: a reader that sees no block there (`<c` is an incomplete
  tag) runs the raw block past empty lines.
- A link reference definition (a line starting with `[` that holds `]:`
  or leaves its label open, where an escaped `\]` does not close it) has
  maybe tags, and so do the lines that may continue it, empty lines not
  ending it (Obsidian): the rest of its label, a destination on a later
  line, an angle-bracket destination up to its `>`, and a title opening on the next non-empty line until its closing
  quote or parenthesis or an empty line. A fence or block marker on those
  lines, or a code span or construct left open there, or a fence line
  right after the definition or right after its `]:`, in or out of
  quote and list markers (a footnote's content), makes every later tag
  maybe.
- Tags in headings, lists, block quotes and table-like lines without a
  delimiter row, after a space, are sure; `# Title` is a heading and
  `#123` is not a tag.
- Frontmatter: the exact key `tags`, as a list of one-tag strings or one
  one-tag string, gives sure tags; any other item or string (several
  words, a leading `#`, digits only, a word YAML 1.1 reads as a boolean,
  number or date), the legacy `tag` key and any other spelling folding
  to `tags` or `tag` give maybe tags; a value that is not text still
  makes tags unknown. When another key folds to `tags` too, every
  declared tag is maybe (Obsidian takes the first key in any case).
- Frontmatter readers may split differently: when a note opens with
  `---` and either marker is not exactly `---` or a YAML line starts
  with `---`, the note is also read as one body (a reader refusing the
  markers) and as frontmatter from the first line to the next line
  starting with `---`, the body after those three characters (Obsidian's
  metadata parser). A tag is sure only when every reading makes it sure;
  a reading whose YAML is unparseable, over 64 KiB, holds more than 100
  aliases (`MAX_ALIASES`; the parser resolves each against every earlier
  node) or holds a non-text tag value makes the note's tags unknown. An
  explicit YAML tag on any node of a reading's YAML (`!!binary x`, which
  Obsidian rejects and the parser accepts) leaves its declared tags
  maybe.
- When the scanner cannot tell where a construct ends (a fence line
  inside another open construct, a fence line less indented than its
  opener, `%%`, `$$` or `<!--` inside a code span, a `%%` or `$$` line
  Obsidian may read otherwise), every later tag is maybe. A `%%` or `$$`
  block closes cleanly only at a line holding just its marker after at
  most three spaces; a `$$` block opens cleanly only at a line starting
  with its one marker (up to three spaces, no container); a run of three
  `%` or `$`, or an odd `$$` elsewhere, is not clean.

Acceptance:

- AC-1: A `#tag` only inside a closed top-level fenced code block (backtick
  or tilde) is never sure: it is maybe, so a `not tag` limit matches the
  note and so does a `tag` deny (guarantee 1). Every `#` run in the body
  is a sure or maybe tag; a second byte order mark makes tags unknown
  (`facts.ts`, `markdown-tags.ts`).
- AC-2: A tag only in an uncertain inline construct (inline code, `%%`
  or HTML comment, inline HTML, math, wikilink, a `#` after a non-space,
  an uncertain terminator) is maybe; the `tag` selector over it is
  unknown, so a `tag` deny and a `not tag` limit both match, and a sure
  tag of the same name makes it true.
- AC-3: Block structure: tags in headings, list items, nested list
  continuations and block quotes are sure, unless the note holds a
  construct of guarantee 2, which leaves no body tag sure; tags in a fence inside
  a quote or list, an unclosed fence, a possibly indented code block, an
  HTML block, a multi-line comment or math block, and after an ambiguous
  construct are maybe. A reference definition's label, destination and
  title give maybe tags, and a fence line as its destination makes every
  later tag maybe (Codex review of 3d846fd, findings 1 and 3). A link
  title holding `)`, on one line or two, and indented code in a nested
  list item give maybe tags (finding 3), as does an indented list marker,
  heading or break short of the last list item's content column (for an
  empty item, the column past its trailing whitespace if that is wider).
- AC-4: Frontmatter as in Spec: `tags` list and one-tag string sure;
  multi-word strings, leading `#`, digits-only items, `tag` and other
  spellings maybe; non-text values unknown. A `---`-prefixed YAML line,
  a marker with trailing blanks or more after it, two keys folding to
  `tags`, and an explicit YAML tag anywhere in the frontmatter leave no
  declared tag sure, and a tag after a `---` prefix line
  is maybe (Codex review of 3d846fd, finding 2).
- AC-5: `explain` prints maybe tags; README and ADR-003 state how tags
  are read; plan backlog item 4 is removed.
- AC-6: Scanning stays linear: a 1 MiB note of backtick runs, `#`
  characters, fence lines, indented lines, markers, blank lines, nested
  list items, image texts and labels, escaped reference labels, or list
  markers or task boxes on one line is
  classified in under a second; so are a fence run before U+2028, a
  frontmatter tag of repeated U+FE0F, and a tag of 96,000 combining marks.
  Frontmatter up to the 64 KiB cap parses in time linear in its keys
  (duplicate keys found with one set per mapping, not the parser's
  pairwise check). No pattern can match a
  character two ways. A tag or frontmatter key with more than 30
  (`MAX_MARK_RUN`, the UAX #15 stream-safe bound) combining marks in a
  row makes tags unknown without being folded (Codex review of 3d846fd,
  finding 4); so does a tag with more than 30 (`MAX_EMPHASIS_ENDS`)
  underscores, a 1 MiB tag of underscore runs is read in under a
  second, and distinct tags of 30 underscores in time linear in their
  count. Frontmatter aliases resolve in linear time: more than 100
  (`MAX_ALIASES`) make properties and tags unknown.

## Scope

Expected files: `src/policy/markdown-tags.ts` (new: the body scanner) and
its test, `src/policy/tags.ts`, `src/policy/facts.ts`,
`src/policy/facts.test.ts`, `src/policy/selectors.ts`,
`src/policy/selectors.test.ts`, `src/policy/acceptance.test.ts`,
`src/policy/explain.ts`, `src/policy/explain.test.ts`,
`src/policy/testing.ts`, `src/contracts.ts` (`FileFacts.maybeTags`),
`src/view/access.ts`, `src/config/migrate.test.ts`, `README.md`,
`docs/current/adr/ADR-003-access-rules.md`, `docs/current/plan.md`.

Negative scope: no new dependency; no change to property facts, path
selectors or the rule algorithm; no change to which notes have unknown
tags; no tag rendering, link scrubbing (backlog item 2) or tag editing.

## Plan

No Markdown parser is in the dependency tree (`package.json`: MCP SDK,
`ignore`, `jose`, `yaml`, `zod`), and none would answer the question: tags
are an Obsidian extension, so a CommonMark parser gives code and HTML
regions but not tag boundaries or the viewer's choices above. Adding one
needs the constitution's dependency screen for a security-relevant path;
a line scanner of about 300 lines that marks each line sure, code or
maybe, plus code spans within a line, is smaller to review and fails
closed wherever it is unsure. Rejected: a CommonMark parser (micromark or
markdown-it: a new dependency that still needs the Obsidian layer);
counting every `#` as maybe outside prose without fences (loses the one
case the Search page settles).

Sequence: failing tests per AC, scanner, facts and selector changes,
explain, docs. Verification: targeted Vitest files, `tsc --noEmit`,
ESLint, `make docs`, `git diff --check`, the Linux suite.

Risks: over-restriction (a `tag` deny now also matches a note whose tag
sits only in inline code, a comment or after punctuation; a `not tag`
limit hides a note whose only tag is maybe); a `tag` deny no longer
matches a note whose tag sits only in a closed fence (viewers agree).

## Slices

No tracker; labels are plan labels, each commit trailed `Task: 009`.

| Key | Scope | Status |
| --- | --- | --- |
| T1 | this task, `docs(tasks): plan reading tags as viewers do` | done |
| T2 | scanner, facts, selector, explain, docs, `fix(policy): read tags as viewers do` | done |
| T3 | reference definitions, `fix(policy): keep tags in reference definitions maybe` | done |
| T4 | frontmatter readings, `fix(policy): keep frontmatter tags maybe where readers split differently` | done |
| T3a | escaped label brackets, `fix(policy): keep a label open past an escaped bracket` | done |
| T5 | link titles and nested list code, `fix(policy): keep tags in link titles and nested code maybe` | done |
| T6 | linear time, `fix(policy): scan tags in linear time for every input` | done |
| T5a | uncertain link titles, `fix(policy): carry every uncertain link title to the next line` | done |
| T7 | blank-line ends, `fix(policy): end carried constructs only at an empty line` | done |
| T8 | reference definitions, `fix(policy): follow reference definitions past empty lines` | done |
| T8a | open spans in definitions, `fix(policy): carry open spans from reference definition lines` | done |
| T9 | indented code in containers, `fix(policy): find indented code in containers after a paragraph` | done |
| T9a | gap before a task box, `fix(policy): count a task box only after a short gap` | done |
| T10 | math and comment markers, `fix(policy): track math and comment blocks as Obsidian opens them` | done |
| T10a | marker runs and closers, `fix(policy): close math and comment blocks only at a bare marker` | done |
| T11 | underscore emphasis ends, `fix(policy): keep tags maybe where an underscore may close emphasis` | done |
| T12 | image texts and labels, `fix(policy): keep tags in image texts and reference labels maybe` | done |
| T8b | fence after a definition, `fix(policy): treat a fence line after a definition as uncertain` | done |
| T8c | fence in a footnote, `fix(policy): treat a fence after a label colon as uncertain` | done |
| T8d | fence in a footnote's container, `fix(policy): find a fence in a footnote's quote or list` | done |
| T7a | raw HTML in an HTML block, `fix(policy): treat a raw HTML start inside an HTML block as uncertain` | done |
| T8e | definitions under a carry, `fix(policy): start a definition under a carried code span` | done |
| T8f | carries in definitions, `fix(policy): end a carried code span at an empty definition line` | done |
| T15 | empty wikilinks, `fix(policy): run an empty wikilink to the line end` | done |
| FR2-1 | nested markers after indentation, `fix(policy): find code after a list item's own indented marker` | done |
| FR2-2 | indented lines after lazy quote lines, `fix(policy): keep a quote's hold on indented lines to a blank line` | done |
| FR2-3 | fences after task boxes, `fix(policy): read a fence after a task box as a list item's fence` | done |
| FR2-4 | open angle destinations, `fix(policy): run an angle-bracket destination to its closing bracket` | done |
| FR2-5 | escaped backticks, `fix(policy): carry a code span an escaped backtick may leave open` | done |
| FR2-1b | markers short of an item's content, `fix(policy): read a marker short of an item's content as maybe code` | done |
| FR2-1c | linear content columns, `fix(policy): keep a line of list markers linear` | done |
| FR3-1 | straddled code spans, `fix(policy): carry a code span a delimiter may straddle` | done |
| FR3-2 | callout types, `fix(policy): read a tag in a callout's type as maybe` | done |
| FR3-3 | strong ends inside a word, `fix(policy): end a tag at a double underscore after a strong opener` | done |
| FR3-4 | fence closers with list markers, `fix(policy): read a fence after a new list marker as an opener` | done |
| FR3-5 | tabs in empty items, `fix(policy): widen an empty item's content column past its tab` | done |
| FR3-6 | escaped dollars, `fix(policy): carry math an escaped dollar may leave open` | done |
| FR3-7 | trailing spaces in empty items, `fix(policy): widen an empty item's column past its trailing spaces` | done |
| FR4-1 | comment openers after text, `fix(policy): open a comment block only at a line-start marker` | done |
| FR2-6 | nested wikilink openers, `fix(policy): run a wikilink holding another opener to the line end` | done |
| T13 | backtick info strings, `fix(policy): treat a backtick run with a backtick info as uncertain` | done |

## Run log

- Against the base tree, 54 of the 55 TASK-009 tests and 6 rewritten
  facts tests failed (`maybeTags` did not exist; AC-1 to AC-4 also on the
  readings). The one passing, AC-4's non-text value, guards unchanged
  behavior. AC-6 failed only for the missing field: the old single
  regex was linear too.
- Independent review (Claude sub-agent, adversarial, read-only; Codex,
  Gemini and Grok excluded by the brief) found four fail-open readings,
  all fixed with tests: an indented line after a closed comment, math or
  HTML block read as prose (High); `‼`, `⁉`, `ⸯ` inside a tag (Medium);
  attributes and link or reference titles spanning lines (Medium); an
  ASCII control character ending a tag (Low). Its Low notes on lone CR,
  case folding, YAML 1.1 scalars and trailing-blank frontmatter markers
  were fixed fail-closed too. The automated security review of 3d846fd
  found two more parser differentials (Medium), fixed with tests: fenced
  lines skipped under a lone CR, and a loose frontmatter marker whose
  YAML opens a fence; the same reading also left frontmatter split at
  lone CRs unseen, now unknown.
- Speed at 8 MiB (the default `fileBytes`), local macOS: blank lines
  took 4.6 s before a blank-line fast path. The first Linux suite run
  failed AC-6 (1 MiB of `#a`: 2.6 s under suite load, 135 ms locally);
  per-tag work now runs once per distinct tag. Final, 8 MiB: under
  0.5 s for blank lines, prose, nested lists, fences and repeated tags;
  0.6 s for 900k distinct tags (base code: 0.24 s).
- Codex review of 3d846fd (head 3232b4a), each claim reproduced by a
  test failing on 3232b4a before its fix:
  - T3: `[a]:` then a `~~~` line read as a closed fence hid `#x`, which
    readers take as prose after the destination; `[a]: b " #x"`, a title
    on the next line and a label over two lines gave sure tags readers
    keep in the definition. 5 tests failed before, pass after.
  - T4: `---\n---x: #x\n---` hid `#x`, which Obsidian reads after its
    prefix closer; `--- ` and `Tags:` beside `tags:` gave sure declared
    tags. 6 tests failed before, pass after. Two earlier AC-4 tests that
    expected a sure `a` under a loose marker now expect it maybe.
  - T3a (automated security review of a6cd410, 2 Medium): `[a\] #x`
    then `b]: /url` closed the label at the escaped bracket and left
    `#x` sure. 1 test failed before, passes after; a guard for a label
    line ending in a backslash passes both.
  - T5: `[a](b ") #x")` ended the destination at the first `)`, and
    `- -     #x` checked only the first list marker's gap; both gave a
    sure `#x` that readers keep in a title or code. 5 tests failed
    before, pass after; an angle-bracket destination guard passes both.
  - T6: a fence regex backtracked quadratically on a tilde run before
    U+2028 (40,000 tildes: 3.2 s) and missed that opener; U+FE0F matched
    two tag-character branches (28 repeats: over 3 s a run); NFC folding
    reordered 48,000 marks quadratically (2.0 s). After: each under 5 ms.
    3 tests failed before, pass after. Codex's other checks: `#🇫🇷` gives
    no tag, but no selector can name it (refused at load) and a tag
    nested above it stays maybe, so no restriction misses; pinned by a
    test passing before and after. YAML 1.1 scalars and lone CR already
    failed closed.
  - T5a (automated security review of 860f910, Medium): quote and
    bracket parity decided whether an uncertain title continued, so a
    quote in the destination (`[a](b'c 'x)`) or an escaped quote in the
    title left the next line's tag sure. Any uncertain destination now
    carries to the blank line. 3 tests failed before, pass after.
  - Fable review of b54638e (Codex capped; recorded as other-family:
    owed), checked against Obsidian 1.15.1's metadata worker run outside
    the repository:
    - T7: an HTML block or a carried link title ended at a line of
      spaces or tabs, where Obsidian continues it: a fence after it hid
      `#x`, or a tag inside it was sure. 4 tests failed before, pass
      after; an empty line still ends an HTML block.
    - T8: a reference definition's carry ended at the next blank line,
      but Obsidian takes its destination, title and label across empty
      lines: a fence there hid `#x`, and a tag in a later title or label
      was sure. 6 tests failed before, pass after; guards that a
      definition ends at an unrelated line, that a footnote starts none,
      and an escaped `\]` in a label, pass both.
    - T8a (security review of T8): definition lines skipped the code
      span and carry checks, so a backtick left open there, which a
      reader seeing no definition takes as an open code span, left a
      later tag sure. 4 tests failed before, pass after. `paragraph`
      stays false on definition lines: it only exempts indented lines
      from the code check, so false is the fail-closed value.
    - T9: after a paragraph line the scanner never looked for indented
      code, though a list item or quote marker interrupts the
      paragraph (`a\n- -     #x`), Obsidian reads an indented line
      after a quote line as code, and a task box (`- [ ]     #x`) was
      not part of the marker. 6 tests failed before, pass after; list
      and paragraph continuations stay sure.
    - T9a (security review of T9): a task box after any gap counted as
      part of the marker, but after a tab or five spaces the box is
      indented code (`-     [ ] #x`). 2 tests failed before, pass
      after.
    - T10: the scanner toggled a `$$` or `%%` block on any odd count,
      while Obsidian opens math only at a line starting with `$$`
      (`x$$` opens none, `$$$$` opens one), closes it only at a line
      ending with `$$`, and starts a fence after a closing `%%~~~`.
      The readings fell out of step: a fence hid `#x`, or a tag in math
      or code was sure. 6 tests failed before, pass after; inline pairs
      and clean blocks keep later tags sure. Cost: a comment closed as
      `%% text` now makes every later tag maybe.
    - T11: a tag's trailing underscores were part of the tag, but
      Obsidian ends it where they close emphasis (`_#x_` and `_a #x_`
      tag `x`, also before `-` or `/`): `x` was dropped and `x_` sure.
      Such a tag and its part before the run are now maybe; past 30
      such runs in one tag the tags are unknown (AC-6). 7 tests failed
      before, pass after; underscores between letters stay sure.
    - T10a (security review of T10): `%%%` was paired by guess while
      `$$$` poisoned, and a block closed at any line ending in its
      marker, after a quote marker, a backslash or text. Now a run of
      three of either poisons, and only a line holding just the marker
      closes a block. 7 tests failed before, pass after. Obsidian reads
      the old way on each probed input (it closes at `a$$` and `> $$`),
      so the cost is more maybe tags after such lines.
    - T12: Obsidian reads no tag in an image's text or a reference
      link's label (`![ #x]`, `[a][ #x]`, also across a line break), but
      the scanner called them sure. Those ranges are now maybe and an
      open one carries. 6 tests failed before, pass after; tags after a
      closed image or label stay sure; a 1 MiB note of them is read in
      under a second.
    - Fable's fuzzers rerun after T12 (fence mode) found three more:
      - T8b: after `[a]:<`, Obsidian reads "```>" as paragraph text,
        not a fence, so `#x` after it was dropped. A fence line ending a
        definition now makes every later tag maybe. 1 test failed
        before, passes after.
      - T8c: `[^1]:~~~` opens a code block in a footnote; the scanner
        read a definition with destination `~~~`, so `#x` was sure. A
        fence after any `]:` now makes every later tag maybe. 3 tests
        failed before, pass after.
      - T7a: the scanner opened an HTML block at `<c`, an incomplete
        tag Obsidian reads as text, and ignored a following `<pre`,
        which Obsidian opens as a raw block running past the empty line:
        `#x` after it was sure. A raw HTML start inside an open HTML
        block now makes every later tag maybe. 2 tests failed before,
        pass after.
    - Fuzzers rerun after T7a (fence mode, seeds 1 and 7) found two more:
      - T8d: a footnote's content may open a quote or list holding a
        fence (`[^1]:>~~~`), which T8c's check missed. Container
        markers after `]:` are now stripped first. 2 tests failed
        before, pass after.
      - T13: "```'`" is no fence in CommonMark, so Obsidian opens one at
        the next "```", but the scanner took the two lines as a loose
        fence and its close: `#x` after them was sure. Such a line now
        makes every later tag maybe. 3 tests failed before, pass after.
    - Fuzzers rerun after T13 (seed 13) found one more:
      - T8e: a heading underline ends a carried code span in Obsidian,
        so `[a]:` on the next line starts a definition whose destination
        `#x` sits past an empty line; the scanner started no definition
        under the carry and called `#x` sure. A definition now also
        starts under a carried inline construct. 1 test failed before,
        passes after.
      - T8f: after T8e an empty line inside such a definition no longer
        ended the carry, so a tag after it turned maybe without cause.
        1 test failed before, passes after.
    - Fable's link fuzzer after T8f found one more:
      - T15: Obsidian reads no link in `[[]]` and pairs its `[[` with a
        later `]]`, so `[[]] #x ]]` holds no tag; the scanner closed the
        wikilink at the first `]]` and called `#x` sure. An empty
        wikilink now runs to the line end. 2 tests failed before, pass
        after.
  - Fable re-review of 1786bef (other-family: owed), six false sures,
    all present at b54638e:
    - FR2-1: `- a\n    -     #x` is code in a list item, but the
      scanner stopped at the plain indentation, which a paragraph
      continues. An indented line whose own markers lead to code is
      now possible code once a list marker came before. 3 tests failed
      before, pass after; a plain paragraph's indented marker line
      stays sure.
    - FR2-2: `> a\nb\n    #x` is code in Obsidian (about 130 per
      500,000 list notes), but the scanner looked for a quote only on
      the line directly before. A quote marker now holds until the next
      blank line. 5 tests failed before, pass after; after a blank line
      indented paragraph lines stay sure.
    - FR2-3: `- [x] ~~~` opens a code block in the item in Obsidian;
      the container strip stopped at the task box, so no fence was
      seen and the next tag was sure. The strip now skips a task box
      after a list marker. 3 tests failed before, pass after.
    - FR2-4: Obsidian runs `[a]: <` across lines, empty ones too, to
      its `>`, so `[a]: <\n#x>` holds no tag; the scanner expected a
      title on the next line and called `#x` sure. An open angle
      bracket now keeps the definition's lines maybe to its `>`. 3
      tests failed before, pass after; a closed one ends at its line.
    - FR2-5: in `a \` b ` c` the escaped backtick is no run, so the
      later one opens a code span over the next lines; the scanner
      paired the two and carried nothing. A line with an escaped
      backtick now carries. 1 test failed before, passes after (a
      second, with a longer later run, passed both).
    - FR2-6: `[[a[[]] #x]]` holds no tag in Obsidian; the empty-link
      rule of T15 applied only to a `[[]]` the first `[[` paired with.
      A wikilink holding another `[[` now runs to the line end. 1 test
      failed before, passes after.
    - FR2-1b: the list fuzzer at Fable's size (2 seeds x 500,000) then
      found 10 false sures of one cause: `10.   a\n     * #x` is code
      in Obsidian, since an indented line that may interrupt a
      paragraph (list marker, heading, break) and falls short of the
      item's content column starts code there. The scanner now keeps
      the last list item's content column and makes such a line
      possible code. 8 tests failed before, pass after; lines at or
      past the column, and plain text short of it, stay sure.
    - FR2-1c: FR2-1b measured each marker's column from the line
      start, so one line of nested markers was quadratic (Fable's
      perf.mjs: 55 s for 160,000 `- `). The walk now keeps its column
      as it moves: 17 ms. Two AC-6 rows (1 MiB of `- ` or `- [ ] ` on
      one line) ran over 180 s before and were stopped; pass after.
  - Fable re-review of d62b3c2 (other-family: owed), one false sure,
    present since b54638e:
    - FR3-1: in `*`*`` then `#x` then `` ` `` Obsidian closes the
      emphasis inside the span, so the span's closing run is literal
      and its opening run pairs with the later backtick; the scanner
      closed the span and called `#x` sure. A code span holding a
      delimiter that may close a construct (emphasis, highlight,
      strikethrough, bracket, wikilink, link destination, math,
      comment, HTML attribute quote) opened before it in the
      paragraph now carries maybe to the next empty line. 13 tests
      failed before, pass after; a span with no delimiter before it,
      or after an empty line, still closes.
    - FR3-2 (tick fuzz, seed 2, present since b54638e): Obsidian reads
      no tag in a callout's type, `>[! #x]`. That range is now maybe.
      4 tests failed before, pass after; a callout's title and body
      stay sure.
    - FR3-3 (tick fuzz, seed 2, present since b54638e): Obsidian reads
      `__ #x__a` as tag `x`, closing the strong run between letters,
      where CommonMark would not; the scanner called `x__a` sure and
      missed `x`. After a double underscore earlier in the paragraph,
      each run of two or more in a tag now gives maybe ends. 4 tests
      failed before, pass after; with none before, `#a__b` stays sure.
    - FR3-4 (list2 fuzz, seed 1, present since b54638e): in
      `- ~~~\n- ~~~\n#x` the second line starts a new item, so its run
      opens that item's fence; the scanner compared prefixes with the
      markers blanked, closed the first fence and called `#x` sure. A
      closing run after a list marker now poisons. 3 tests failed
      before, pass after; a fence closed inside its item stays clean.
    - FR3-5 (list2 fuzz, seed 1, present since b54638e):
      after the empty item `1.    \t`, Obsidian reads `    # #x` as
      code, so it counts the tab into the item's content column; the
      scanner put the column one past the marker. An empty item with
      a tab after its marker now takes the column past the tab. 2
      tests failed before, pass after.
    - FR3-6 (tick fuzz, seed 3, beyond Fable's seeds, present since
      b54638e): `$a\$` holds one real `$`, which opens math over the
      next lines in Obsidian; the scanner counted two and carried
      nothing. A line with `\$` now carries. 2 tests failed before,
      pass after; math closed on its line still ends there.
    - FR3-7 (list2 fuzz, seed 5, beyond Fable's seeds, present since
      b54638e): FR3-5 in general form. After `*` and four spaces,
      Obsidian reads `    + #x` as code, counting the spaces into the
      empty item's column. An empty item now takes the column past its
      trailing whitespace when that is wider. 2 tests failed before,
      pass after; list2 seeds 1 to 6 and list seeds 4, 42, 55: 0.
    - The Linux suite on 7f97e9a failed two AC-6 rows (blank lines
      1,040 ms, nested list items 1,132 ms; limit 1,000 ms): the round
      added per-line work. Skipping it where a note or line cannot need
      it (no `__` in the note, no code span on the line, a shape cache
      without key strings) brings local times back to d62b3c2's (blank
      lines 63 ms against 65 ms, nested items 60 ms against 60 ms).
  - Fable review of 8274d20 (other-family: owed), one dropped tag,
    present since b54638e:
    - FR4-1: Obsidian opens no comment at `a%%`, `- %%` or `> %%`;
      the scanner did, paired it with a later `%%` and read a fence
      after it as real, dropping `#x` that Obsidian reads. A lone `%%`
      now opens a block only first on its line, outside containers,
      like `$$`; anything else poisons. 8 tests failed before, pass
      after; `%%a` then a marker line still closes cleanly.
    - Verified at 2f0da27 at Fable's sizes, 0 hits: fence 5, 6, 8,
      32, 52, 72; body 2, 3, 31, 51, 71; fm 7, 53, 73; link 0, 3, 41,
      54, 74; list 4, 42, 55, 75; list2 1, 5, 61, 62, 76; tick 2, 3,
      63, 77. Regress against d62b3c2 and 8274d20 (seeds 11, 56, 78,
      body and fm): 0 worse. Linux suite: 1210 passed, exit 0.
  - Fable adversary 5 (same family; other-family owed), 12 findings
    against 6659861: three dropped tags (a table delimiter row, a
    second byte order mark, a fence after `$$` in a list), seven false
    sures (odd whitespace or a tab after a marker, footnote and HTML
    blocks, list fences, comments, quoted attributes), quadratic
    frontmatter keys, and `#public` with U+FE0F read as `public`.
    Fixed by construction, not per finding. Against 6659861, 40 of
    the 42 new finding tests failed, and so did the property test
    (seed 72, 20,000 line-built notes).
    - Guarantee 1 (ae8657e): every `HASH_TAG` candidate and its parts
      are at least maybe; a second byte order mark makes properties
      unknown.
    - Guarantee 2 (336dcec): a note holding a construct from its list
      has no sure body tag; 17 finding notes and 13 construct cases.
    - Finding 11 (2ef3cf4): duplicate keys found with one set per
      mapping; 64 KiB of keys 670 ms before (test failed), 35 ms after.
    - Finding 12 (a655d76): a tag holding U+FE0F is maybe; 2 tests
      failed before.
    - Verified at a655d76, 0 hits: repro.mjs 22 of 22; fuzz5 modes ws,
      html, ent, table, obs, deep, mix, fm at seeds 1 (60,000), 2 and
      3 (300,000), 11 (400,000, drops) and 12 (300,000, false sures);
      the round 5 seeds of fuzz.mjs and linkfuzz.mjs at their sizes.
      Regress against 6659861, seeds 11, 56, 78, body and fm: 0 worse,
      0 more unknown. perf, perf2, perf3, perf5, perf5-fm: every row
      linear (last doubling at most x2.5 on sub-millisecond rows).
    - The Linux suite on 33eee58 failed two AC-6 rows (nested list
      items 1,190 ms, list markers on one line 1,125 ms; limit
      1,000 ms). 467f60a skips per-line work a line cannot need:
      local times 59 and 50 ms against 6659861's 65 and 58 ms, and
      2.4 million generated notes read the same as at a655d76.
    - Precision, appending `#probe` after a blank line to each note:
      sample vault 3 of 3 sure before and after; repository Markdown
      42 of 45 sure before, 19 after (tables 16, inline HTML with a
      quote 5, comment 1); package READMEs 174 of 206 before, 56
      after (reference definitions 50, comments 25, tables 19).
  - Round 7, Codex review of 4fcf9b7 (other family), four High, one
    Medium, one Low, each reproduced in code and against Obsidian
    1.15.1's metadata worker. Fixed by class: the candidate pass
    ignores emphasis and keeps the part before every underscore
    (`_ #x_é` dropped `x`); the sure test's flanking check is ASCII,
    as Obsidian's is, and an underscore beside a non-ASCII character
    joins the construct list; any `$` carries to the next line up to
    an empty line (`$ $`, `#x`, `$` was sure); the container check
    reads a task box and the whitespace after it
    (`- [ ]     \f #x` was sure); an explicit YAML tag leaves declared
    tags maybe (`a: !!binary x`, which Obsidian rejects); more than
    100 aliases make frontmatter unparseable (7,500 alias pairs took
    476 ms, now 26 ms). `#🇺🇸` (Low) recorded, not fixed: no selector
    can name it. 18 tests failed before (17 new, plus the property
    test extended to underscore parts), pass after; a timing test for
    distinct tags of 30 underscores (4,000 against 1,000 tags) failed
    against a quadratic filter found in this round (1,303 ms against a
    921 ms bound) and passes. Fuzzers at 0 hits: an
    extended fuzz5 (task boxes, non-ASCII underscores, `$ $`, YAML
    tags, aliases), which found each class against 4fcf9b7; fuzz.mjs
    fence 5, body 2, fm 7; linkfuzz link 0, list 4, list2 1, tick 2;
    regress against 4fcf9b7, seed 11, body and fm: 0 worse, 0 more
    unknown. Precision against 4fcf9b7 unchanged: `#probe` sure in
    3 of 3, 19 of 45 and 56 of 206 notes, and on 385 of 1,279 and
    556 of 6,082 sampled lines; the cost is a maybe tag for the part
    before each underscore.
  - Speed at 8 MiB after T6, local macOS: 0.5 s nested lists, 0.9 s
    900k distinct tags or link titles, 1.9 s for a loose frontmatter
    marker over a body of tags (two readings scanned; 0.7 s without
    frontmatter).

## Independent review

- Adversaries 1 to 5: Fable, same family as the implementer.
- Other-family review: owed, the owner's to run (AGENTS.md asks for it
  on a security-sensitive diff).

## Outcome

Pending
