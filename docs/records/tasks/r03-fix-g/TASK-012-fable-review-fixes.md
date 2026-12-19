---
status: closed
release: r03-fix-g
number: 012
size: M
prd: PRD-001.R2, R6, R50, R65
---

# TASK-012 — Fable review fixes

## Spec

Closes the seven "New bypass" items of the r03 Fable review of TASK-006
H1 and TASK-007, and those of its reviews of this task's rounds G and H. Governing: PRD-001 R65 and R50, ADR-003 (an extension's
content check applies on every write route; coverage probes only vault
paths), ADR-004 Breaks 5 (names refused on every platform), ADR-002
(`src/upload/` decides whether bytes are safe to store). Where a reading
is ambiguous, the check refuses.

- AC-1: css whose `@import` is split by a comment, with `/*` inside an
  earlier string, refuses (`active.ts`).
- AC-2: a css URL whose leading characters are C0 controls (by escape
  or raw) refuses as the URL a parser reads (`active.ts`).
- AC-3: an escaped `\@namespace` before `url(` no longer reaches the
  namespace exemption: it holds only in a style sheet before its first
  `{`, never in a style attribute (`active.ts`).
- AC-4: a quoted URL from elsewhere refuses wherever a reader may take
  the string as a URL (after anything but a name, a number, `=` or a
  comment's start; `@import`, `ltr`, `rtl` count), so one defined in a
  custom property and used through `var()` or `if()` in an image
  function refuses, in a css file, a style element
  and across html `style` attributes (`active.ts`).
- AC-5: the create and move routes check an upload type's content
  against its configured media type too, so a markup type configured as
  css or css configured as markup gets both checks (`check.ts`,
  `write-view.ts`).
- AC-6: device stems with spaces before the dot (`NUL .md`) and
  `CONIN$`, `CONOUT$`, with or without an extension, refuse as segments
  (`fd.ts`).
- AC-7: `FactStore.coverage` throws for a path any segment rule refuses,
  not only for one `parseRel` refuses (`facts.ts`).
- AC-9: (Codex recheck of H1) `explain` validates both operands before
  it reads the configuration, opens the root or probes git (`cli.ts`,
  `policy/explain.ts`).
- AC-10: (Fable review G, 1) a css file holding a C0 control other than
  tab, line feed, form feed or carriage return refuses, as markup does,
  so an ISO-2022-JP escape (named by `@charset` or the linking page)
  hides no text from the UTF-8 reading (`active.ts`).
- AC-11: text the check passes reads, in no other encoding of the
  WHATWG Encoding standard, with ASCII the UTF-8 reading lacks; a
  multi-byte decoder may only take one byte 0x40 to 0x7E after a
  non-ASCII character as a trail (`active.test.ts`).
- AC-12: (Fable review G, 2) a quoted URL from elsewhere that AC-4
  refuses in css refuses in any markup attribute value too, raw and
  with references decoded, as svg presentation attributes (`mask`,
  `cursor`) and animation values (`<set to>`, `values`) are css
  (`active.ts`).
- AC-13: (Fable review G, 3) an upload type configured as a markup or
  css media type is checked as that type whatever its extension's class:
  it must be valid UTF-8 and pass `activeContent` (`check.ts`).
- AC-14: (Fable review H, N1) an unquoted markup attribute value, and
  the white space before any value, end only at ASCII white space or
  `>`, as HTML reads them, so U+00A0 or another non-ASCII space hides no
  string after it (`active.ts`).
- AC-15: (Fable review H, N2) a tag name or namespace prefix ends only
  at ASCII white space in the markup check, the svg root and svg mention
  scans and the Office XML reader, so a prefix holding U+1680 (an XML
  name character libxml2 accepts) hides no element or `href`
  (`active.ts`, `svg.ts`, `xml.ts`).
- AC-16: (Fable review H, N3) the `@namespace` `url()` exemption holds
  only in a style sheet (a css file or style element), never in a
  markup attribute value (`active.ts`).
- AC-8: each fix has a test named with its acceptance ID that fails
  before the fix; README, PRD-001 R65 and plan backlog item 8 state the
  new refusals and the accepted false refusals.

## Scope

Expected files: `src/upload/active.ts`, `src/upload/check.ts`,
`src/view/write-view.ts`, `src/resolver/fd.ts`, `src/policy/facts.ts`,
`src/cli.ts`, `src/policy/explain.ts`, their tests (`active.test.ts`,
`upload.test.ts` or `write-view.test.ts`, `resolver.test.ts`,
`facts.test.ts`, `cli.test.ts`),
`README.md`, `docs/current/product/PRD-001-*.md` (R65 wording),
`docs/current/plan.md` (item 8).

Negative scope: no PDF or Office change; no new dependency; no change
to `parseRel` or `pathFacts`; the review's "Not covered" questions stay
open.

## Plan

Confirm each finding with a failing test first, then fix; one
`fix(...)` commit per group (css AC-1 to AC-4 with AC-8 docs, move
route AC-5, device stems AC-6, coverage AC-7), each with `Task: 012`.

- css: one rule replaces the image-function string rule: every quote in
  css (escapes undone, comments kept) that follows anything but a name,
  a number, `=` or a comment's start (`@import`, `ltr`, `rtl` count) and
  starts a URL from elsewhere refuses, read
  as a URL parser reads a string (leading controls and spaces dropped,
  tab and line breaks removed). Quotes are never paired, so no comment
  or string can hide one; a quote closing an attribute inside an inline
  svg data URL, or in prose in a comment, follows other text and passes.
  This closes AC-1 and AC-4 without a css tokenizer. `fold` also drops
  C0 controls (AC-2). The `@namespace` exemption holds only before a
  style sheet's first `{`, where no url() but `@import`'s loads (AC-3).
- AC-5: `checkUpload` takes the configured media type and passes it to
  `activeContent`.
- AC-6, AC-7: widen the device rule; validate with `segmentsOf` in
  `coverage`.

Verification: targeted Vitest files, `tsc --noEmit`, ESLint on changed
files, `make docs`, `git diff --check`, full suite on Linux; the
real-file sweep of fix F (svg, html and css under /Applications and
/System) before and after the css change.

Rejected: refusing `var(` inside an image function (needs a paren reading
that strings, comments and url tokens can each mislead, so a css
tokenizer); refusing every quote that starts a URL (the first draft:
`a[href^="http://"]`, the svg namespace attributes inside inline svg
data URLs, and EPUB and dictionary `@namespace` strings refused, 15
real files); exempting only the xhtml and svg namespace names (refused
the real EPUB and dictionary style sheets); a css tokenizer that pairs
strings (one misread `url(` token shifts every later string).

## Run log

- AC-1 to AC-4: each test failed before the fix (`expected undefined to
  be 'css contains an external resource (css)'`).
- Real-file sweep (6472 UTF-8 css, svg, html and htm paths under
  /Applications and /System, 3254 outside the /System/Volumes/Data
  aliases; base 49a5da6 against the fix): the first draft refused 15
  more files; the final rule refuses none more.
- AC-5: confirmed; `checkUpload("css", html script, limits, "text/html")`
  passed, and on Linux a move of html with a script from `s.cx` to
  `s.css` (both `text/html`) succeeded. The create route had the same
  gap for `bytes` uploads; one change closes both. README already states
  the behavior.
- AC-6: confirmed; `NUL .md`, `CONIN$` and `CONOUT$` were valid
  segments. Leading spaces (` NUL.md`) are left as they were: not shown
  to reach a device.
- AC-7: confirmed; `coverage(["NUL.md"])` resolved and ran git.
- AC-9: confirmed; the test failed with `explain --path NUL.md`
  loading the configuration, and `inspect` then opens the root and
  builds the fact store (git probe with git-crypt) before `explain`
  checked the operands.
- Security review (Medium): the first AC-4 rule listed the characters a
  URL string follows, so one after `{`, `;` or `[` (a custom property
  value, an `if()` branch) passed; the test failed on it. The rule now
  lists what a URL string never follows instead. The sweep then refused
  one more file (a comment `/* "top: 0; ..." */` in a stock style
  sheet); a comment's start joined the list, and the sweep matches the
  earlier result again.
- Not covered: `attr()` in an image function or `src()` reads a markup
  attribute this check does not read as css; CSS Values and Units 5,
  section 7.7.2 "Security" (8.7.2 in the editor's draft), makes an
  `attr()`-tainted value used as or in a `<url>` invalid at
  computed-value time (`src(attr(x))`, `image(attr(x))`, through
  registered custom properties too), so the check relies on the browser
  there: an engine with typed `attr()` but no taint tracking would load.

- AC-10: confirmed; `@charset "iso-2022-jp";@import ESC(B"https://…";`
  passed (the check read `@import(b"`, a quote after a name), and
  ISO-2022-JP reads `@import "https://…"`. Real-file sweep (6415 UTF-8
  css, svg, html and htm paths, base 27b6fd2 against the fix): none
  refused more.
- AC-11: the test failed before AC-10 (ISO-2022-JP read every shift
  sample differently and the check passed each). Why no other encoding
  differs, by the WHATWG Encoding standard: the single-byte encodings
  (section 9) and x-user-defined (14.5) read 0x00 to 0x7F as ASCII and
  every other byte as non-ASCII; EUC-JP (12.1) takes trail bytes 0xA1
  and up only; ISO-2022-JP (12.2) leaves its ASCII state only on ESC,
  now refused; GBK and gb18030 (10), Big5 (11), Shift_JIS (12.3) and
  EUC-KR (13) may take the byte after a lead byte (0x81 and up, so after
  a non-ASCII character) as a trail when it is 0x40 to 0x7E, making one
  non-ASCII character that joins no tokens and is never a quote, `<`,
  `=`, `(`, `,`, `:` or white space (gb18030's four-byte form needs a
  digit after a byte 0x81 and up, after which valid UTF-8 holds a
  continuation byte); UTF-16 (14.2) applies only through a BOM, invalid
  UTF-8, or detection, since HTML and CSS Syntax 3 (section 3.2) read a
  UTF-16 label as UTF-8, and reads ASCII only from a zero byte, a
  refused control; replacement (14.1) reads the input as one U+FFFD.
- AC-12: confirmed; `mask="image-set('https://…' 1x)"`, the same in
  `cursor` and `<set to>`, passed: only style attributes and elements
  got the string rule. Every attribute value now gets it; refusing
  `image(` and `image-set(` outside style was rejected, as it refuses
  prose (`image(s)`), and with white space removed misses `mask="luminance
  image('…')"` unless it reads tokens. Sweep: none refused more.
- AC-13: confirmed; `checkUpload("bmp", "BM<p>x</p><script>…", limits,
  "text/html")` passed (bmp's signature is ASCII), and on Linux a move
  from `s.cx` to `s.bmp`, both `text/html`, succeeded. A move to an
  extension outside the upload list already decoded the bytes (lossily)
  and checked them by media type; AC-11's reasoning holds for that
  reading, as an invalid byte is never read as ASCII either.
- Accepted false refusals from round G (also in plan item 8): a css file
  holding a control character other than tab, line feed, form feed or
  carriage return; a quoted URL from elsewhere in any markup attribute
  value after anything but a name, a number, `=` or a comment's start
  (`title="Source: 'https://example.com/'"`); any bytes of an upload
  type configured as markup or css that are not UTF-8 (a png mapped to
  `text/html` always refuses).
- AC-14: confirmed; `<p style=/*U+00A0*/background:image-set('https://…'1x)>`
  and the same in an svg `mask` passed: `isSpace` took every Unicode
  white space, so the value ended at U+00A0. It and the style start tag
  reader now take HTML's ASCII set only. Sweep (6415 paths, base ed708c9):
  none refused more. Checked and left wide, since a wider set there only
  refuses more: the attribute-name pattern (a name ending at U+00A0 is
  read as a second name), `srcset` splitting, and css white space removal.
- AC-15: confirmed; with `xmlns:aU+1680` bound to svg, `<aU+1680:script/>`
  passed, `<aU+1680:image href="https://…">` passed as an anchor `a`,
  a `<aU+1680:style>` element went unchecked, an ODF part naming
  `<aU+1680:svg` was not taken as svg, and the Office reader ended the
  name at U+1680. Name and prefix classes now exclude only ASCII white
  space; the lookaheads after a name stay wide (they only refuse more),
  and `hasSvgRoot` now wants XML white space, `/` or `>` after `<svg`.
  Sweep: none refused more.
- AC-16: confirmed; `<rect mask="\@namespace url(https://…)"/>` passed:
  the whole-text `url()` pass reads markup as a style sheet. Running that
  pass without the exemption refused the namespace declarations in style
  elements that AC-3's test keeps (EPUB and dictionary sheets), so each
  attribute value outside the named ones now also gets the `url()` rule
  without it, read only when it holds `(` or an escape. Sweep: none
  refused more; the linearity test stays at its round H time.
- Kept wide, as the white space there only adds refusals: `srcset`
  splitting, css white space removal, the svg DOCTYPE system id, and the
  lookaheads after a tag name. The URL scheme check now ends values the
  HTML way as well; U+00A0 before `javascript:` reaches no scheme, as a
  URL parser strips only U+0000 to U+0020.

## Independent review

Codex is capped (spend cap; Gemini and Grok quotas also spent), so each
round was reviewed by Claude Fable as a same-family stand-in, per the
owner; other-family: owed, to be rerun with Codex when its cap resets.

- Round G upload commits: six items fixed; two older Medium gaps found
  (ISO-2022-JP css, quoted URLs in svg presentation attributes) and one
  Low (a non-text type mapped to markup), fixed in round H.
- Round H: gaps 1 and 3 closed; gap 2 open for unquoted values ended by
  non-ASCII white space (N1, Medium), plus N2 and N3 (Low), fixed in
  round I.
- Round I: N1-N3 closed; no new bypass in 148 probes (vertical tab,
  NUL, form feed and every `\s` left wide checked in the less-refusing
  direction).
- Codex (2026-12-19, after the cap reset), on `9c9e130..9ed9ae0`: four
  Low, no bypass named. One benign relaxation (a quote inside a comment)
  now has a test; plan item 8 now names suffix keywords, C0 and DEL
  only, and the configured-type refusal. Codex declined the bypass
  question (Q2), so the other-family review of these rounds is partial.

Reviewer: Fable (same family; other-family owed, Codex, Gemini and Grok
out at the time) for rounds G to I, last round with no new bypass in 148
probes; Codex (other family) on `9c9e130..9ed9ae0`: four Low, all fixed,
but it declined the bypass question, so the other-family security review
is partial and still owed.
Verdict: accepted

## Outcome

- [x] AC-1: 7ae938f, `active.test.ts` (TASK-012 AC-1).
- [x] AC-2: 7ae938f, `active.test.ts` (TASK-012 AC-2).
- [x] AC-3: 7ae938f, `active.test.ts` (TASK-012 AC-3).
- [x] AC-4: 7ae938f, 154f65d, `active.test.ts` (two AC-4 tests, the
  second from the security review).
- [x] AC-5: 41f6ec6, `upload.test.ts` and `write-view.test.ts` (TASK-012
  AC-5).
- [x] AC-6: 4f27b13, `resolver.test.ts` "TASK-012 AC-6".
- [x] AC-7: 5dca617, `facts.test.ts` "TASK-012 AC-7".
- [x] AC-9: 6f5fe8c, `cli.test.ts` "TASK-012 AC-9".
- [x] AC-10: 49449ad, `active.test.ts` (TASK-012 AC-10).
- [x] AC-11: 49449ad, `active.test.ts` (TASK-012 AC-11).
- [x] AC-12: e4b40f6, `active.test.ts` (TASK-012 AC-12).
- [x] AC-13: 7909820, `upload.test.ts` (TASK-012 AC-13).
- [x] AC-14: 1c11c23, `active.test.ts` (TASK-012 AC-14).
- [x] AC-15: 2fb30ee, `active.test.ts` and `upload.test.ts` (TASK-012
  AC-15).
- [x] AC-16: 9ed9ae0, `active.test.ts` (TASK-012 AC-16).
- [x] AC-8: each fix above has a test named with its ID that failed
  before it (Run log); README and PRD-001 R65 updated in 7ae938f,
  e4b40f6, 7909820 and the round H commits; plan item 8 states the
  refusals and accepted false refusals (53d8461).

Targeted Vitest files pass on r03 at 1994478.
