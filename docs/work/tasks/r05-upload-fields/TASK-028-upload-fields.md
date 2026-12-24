---
status: active
release: r05-upload-fields
number: 028
size: M
prd: PRD-001.R65
---

# TASK-028 — Check Office uploads as Office reads them

## Spec

A Claude-only security review of 0.4.0's upload checks found one High
(H1) and two Medium (M1, M2) gaps in the Office field, formula and
workbook-link checks, each reproduced before fixing. Governing: PRD-001
R65.

- AC-1 (H1): every element that is not a `w:` one (Markup
  Compatibility branches, ignorable and foreign elements), every content
  control (`w:sdt`) and every table cell (`w:tc`) is a field scope: a
  field begins and ends inside one, no mark or code inside it reaches a
  field open outside it, a `begin` inside it meets the nested field rule
  against the field open outside, and a whole field inside it is checked
  when it ends. A field's marks and code lie in the tracked change it
  begins in (`w:ins`, `w:del`, `w:moveFrom`, `w:moveTo`, keyed by kind,
  author and date) or in none; its code, and the `separate` (or an `end`
  before any) ending its code, lie in the begin's own element. Text
  boxes in both branches, a field in a
  field's result, a field in a content control, and a field inserted or
  deleted with tracking on (across paragraphs too) still pass.
- AC-2 (H1): a field element (`fldChar`, `fldSimple`, `instrText`,
  `delInstrText`) must be a `w:` element, `w` must name WordprocessingML
  exactly, one namespace throughout a part, `w:fldCharType` is exactly
  `begin`, `separate` or `end`, a code element holding another tag
  refuses, one field's code comes from `instrText` or `delInstrText` but
  not both, and an XML part must be one root element whose elements nest
  (legacy `.vml` parts are exempt and may hold no field element).
- AC-3 (M1): an OOXML formula-named element holds text alone or elements
  alone; text beside a child refuses, and an element-only one's
  descendant text, nested formula elements included, is joined and
  checked; past four times the part's length of joined text it refuses.
  An equation's `m:f` and an Excel 2010 `x14:formula1` pass.
- AC-4 (M2): a formula naming another workbook refuses: a bracketed
  workbook then a name (quoted or not, `:` allowed) and `!`; a quoted name
  before `!` holding `[`, `]`, `\`, `/`, `?` or `*`, ending in a workbook
  or data-file extension, or over 260 characters; an unquoted name ending
  in one. The `![` intersection exemption applies to `of:` formulas only.
  `externalLink`, `externalLinkPath` and `externalLinkLong` relationships
  and `ddeLink`, `oleLink` and `externalBook` elements in any part
  refuse. Structured references, quoted sheet names and 3D ranges, prose
  in `val` attributes, and OpenFormula intersection pass. A Word mail
  merge (`w:mailMerge`) refuses: its OLE DB connection string and query
  sit in `w:val` attributes, not only in relationships.
- AC-5: README upload rules, PRD-001 R65, CHANGELOG `Unreleased`
  (Security).

## Scope

Expected: `src/upload/office.ts`, `src/upload/relationships.ts`,
`src/upload/office-hostile.test.ts`, `README.md`, `CHANGELOG.md`,
`docs/current/product/PRD-001-gummy-vault-mcp.md`.

Negative scope: the review's Lows (OpenDocument, PDF, ZIP, css and link
edge cases) stay for a later task; no namespace resolution beyond the
`w` prefix; no new dependency or configuration key.

## Plan

- `ooxmlPart` tracks open elements; a mismatched or missing end tag, or
  content after the root, is UNREADABLE. Entering a scope saves the
  field stack, the innermost field open outside and their count, and
  starts an empty stack; leaving it refuses a field begun inside and
  still open, checks code with no `begin`, and restores the saved stack.
- `textOnly` reads an element's text only when its own end tag is the
  next tag; `instrText`, `delInstrText` and formula elements use it; a
  formula element starting with a child is tracked so text beside its
  children refuses.
- `namesWorkbook` scans bounded runs (260 characters) so it stays linear.

## Run log

- Each new test fails on b961913's `office.ts` and `relationships.ts`.

## Independent review

Tier 1 (same family), changes requested on the first draft; fixed:

- H-1 (a lone `begin` or `end` inside a scope split the field): a field
  lies within one scope; marks and code inside a scope cannot reach an
  outer field; `begin` meets the nested-field rule across scopes.
- H-2 (ignorable content matched by prefix): every non-`w:` element is a
  scope, and `xmlns:w` is compared exactly.
- H-3 (deleted code joined to live code): tracked changes are scopes,
  and one field never mixes `instrText` and `delInstrText`.
- M-1, M-2, M-3, L-1, L-3, the content-after-root and comment nits:
  fixed as in AC-3, AC-4 and AC-2; guard tests carry the review's inputs.
- Not taken: L-2 (`]...!` inside a string literal refuses; kept so a
  bracketed name holding `"` cannot hide a workbook reference) and L-4
  (field elements under another prefix or the default namespace refuse;
  stated in README).

Recheck, changes requested on the second draft (0 High, 4 Medium); fixed:

- R-1 (element-only formula's descendant text unchecked): joined and
  checked at its end tag.
- R-2 (tracked fields spanning paragraphs refused): tracked changes are
  no longer scopes; a field's marks and code carry one revision key.
- R-3, R-5: `w:sdt` and `w:tc` are scopes. R-4: one `w` namespace per
  part. R-6 and two nits: data-file extensions, unbounded unquoted name,
  `![` exemption for `of:` only. Each guard test fails when its fix is
  reverted.
- Not taken: R-7 (prose ending `'...'!` in a `val` refuses; `val` holds
  formulas in conditional formats, so the rule stays).

Automated security review of the committed fix (3 findings); fixed:

- A formula child's text now joins its element-only parent's text, and
  a nested element-only formula's text joins its parent's (nesting
  capped at 64 so the check stays linear).
- A field's revision key covers every enclosing tracked change, a change
  naming its author or date twice refuses, and a field's code lies in
  one tracked-change element, so rejecting one element of a
  same-author change cannot remove part of a code.
- Field and tracked-change element names and field attribute names must
  be spelled exactly; the `w` prefix is case-sensitive.

A second automated pass (2 findings); fixed: a field's code lies in the
tracked-change element its begin lies in (rejecting an element holding
one field's end and the next one's begin leaves no code behind), and
revision keys are interned numbers with nesting capped at 16, so long
authors cost linear work.

A third automated pass (2 findings); fixed: attribute spelling is read
from the attribute names as written, not the tag's text (a decoy in
another value no longer passes), and covers a tracked change's author
and date; an element-only formula's joined text is also tested with
literals kept, since a reader may pair quotes across pieces otherwise.

A fourth automated pass, on the rebuilt commit (3 Medium); fixed: a
`w:fldCharType` must be exactly `begin`, `separate` or `end` (it was
trimmed and lowercased); the `separate`, or an `end` before any, lies in
the begin's tracked-change element (two tests that passed a `separate`
in another element now refuse); joined formula text is read again at
most four times the part's length plus 64 KiB (the depth cap alone
allowed 64 times). Not taken: refusing code with no `begin`, which is
already checked as a field when its scope ends. Each guard fails when
its fix is reverted.

A fresh-context adversarial bypass search (Fable, same-family; it does
not replace the owed other-family search) ran about 60 inputs against
the check: no High or Medium; one Low, a mail merge's data source in
`w:val` (`w:odso`/`w:udl`, `w:connectString`, `w:query`), unverified as
loaded on open; fixed by refusing `w:mailMerge`, with its guard.

Codex (OpenAI, high effort) verified AC-1 to AC-4 by inspection and
declined to search for bypasses; its three wording findings are fixed
(AC-3's join, PRD-001 R65's formula markup, a test name).

## Outcome

Pending
