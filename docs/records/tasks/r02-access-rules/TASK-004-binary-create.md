---
status: closed
release: r02-access-rules
number: 004
size: M
prd: PRD-001.R65, R50, R64
---

# TASK-004 — Binary create: upload attachments through MCP

## Spec

Implement CHG-003: `create` writes an attachment from base64 `bytes`, under
create's existing rules, limited to a built-in safe-type allowlist that
configuration only narrows, with content checks that refuse scripts and
malicious files. Owner request 2026-12-17; decisions as recorded in CHG-003.

- AC-1: png, jpg, gif, webp, pdf, docx, odt, svg and html uploads are
  written through the MCP server, audited with bytes and media type, and
  read back byte for byte.
- AC-2: Exactly one of `content` or `bytes`; invalid base64 is refused.
- AC-3: Bytes without their type's signature are refused (png named .jpg).
- AC-4: Past `bounds.uploadBytes` the file-limit error answers; the default
  `requestBytes` fits a maximal upload.
- AC-5: An extension outside `uploadTypes`, outside the allowlist or on the
  never list is not uploadable; `uploadTypes` naming one refuses the start;
  the two lists are disjoint. No create (content or bytes), edit or move
  target writes a file of a never-listed type, a folder ending in a macOS
  code bundle extension, or a name with a bidirectional control, whatever
  `types` lists.
- AC-6: Office packages with a VBA project, ActiveX, a macro sheet, an
  add-in, an attached template, an embedding that is neither an image nor
  an xlsx or docx passing the same check one level deep, macro-enabled or
  external-link content types (character references decoded), an external
  non-hyperlink relationship, a hyperlink to a scheme other than http,
  https or mailto, a Word field not on the safe-field list, with an empty
  name, or nested before the separator of any field but IF, = or COMPARE
  (split runs, any case), an
  ODF event listener, script or macro folder, an XML part with a DTD or
  over 1,000,000 tags, any ZIP structure but
  one end record and local entries matching the directory contiguously, or
  the wrong kind are refused, while presentation media, HD Photo, tif and
  signed documents pass; inflation is capped at four times
  `min(uploadBytes, fileBytes)` and the field scan is linear.
- AC-7: A PDF whose body or object streams name JavaScript, a launch,
  remote go-to, submit-form or import-data action, additional actions,
  embedded files, rich media, XFA or a `javascript:` URI (escapes decoded,
  indirect values resolved), that is encrypted, or whose object or
  cross-reference stream is not Flate with at most a PNG predictor, is
  damaged or inflates past its cap, that nests object streams more than
  four deep, or whose streams or object headers readers may place
  differently (an unparsed owning dictionary, a header inside another
  object, a stream with no `endstream` or inside another's data), is
  refused, as is one without a cross-reference chain from its last
  `startxref` whose in-use entries all resolve; other zlib stream data is
  inflated and scanned whatever its filter, image and font data excepted.
  Coverage stays the physical sweep: every byte scanned, every zlib
  stream inflated, a superset of what any revision loads. The scan is linear: for each
  adversarial shape, CPU time at 4n stays under 8 times that at n (best
  of 3), and under 5 s at the largest input; the review's open streams
  take under 2 s of CPU at 8 MiB. An
  svg is read back as text.
- AC-8: svg, html and css must be UTF-8; an svg needs an `<svg>` root;
  none may hold what runs script in a browser, on any write route.
- AC-9: An existing name, an access-rule denial, and any write under
  `.obsidian/` (create text and bytes, edit, move into, delete) are refused.
- AC-10: The audit log never holds upload content; refusals carry the reason.
- AC-11: Every HTTP response is JSON with `X-Content-Type-Options: nosniff`.
- AC-12: `explain` treats create of an upload type as allowed by type.
- AC-13: `diff` and the start ack report an extension newly uploadable
  (`upload-type-added`) and bind the upload set into the ack hash; a state
  stored before uploads reads as an empty set.

## Scope

Expected files: `src/upload/` (types, base64, check, zip, office, pdf,
pdf-object, predictor, relationships, xml, svg, refusal, testing, tests), `src/view/write-view.ts`, `src/view/tools.ts`,
`src/view/caller-view.ts`, `src/view/path.ts`, `src/mcp/tools.ts`, `src/http/handler.ts`,
`src/http/testing.ts`, `src/config/config.ts`, `src/contracts.ts`,
`src/audit/file-audit.ts`, `src/policy/explain.ts`, `src/cli.ts`,
`src/wiring.ts`, `src/e2e.uploads.test.ts`, existing tests touched by the
`Bounds` and audit changes, `README.md`, `examples/`.

Negative scope: no edit of binary files, no resizing or conversion, no
change to read, list, search, move or delete semantics, the resolver, or
`rules.ts`; no change to `DEFAULT_TYPES`; no bounds in `diff` (bounds cap
size, not reach); no new dependency; nothing under `docs/current/`.

## Plan

Allowlist, never list and signature table in `src/upload/types.ts`;
`checkUpload` dispatches to a strict bounded ZIP reader (no ZIP64,
encryption, gap, overlap or duplicate names; one end record; local headers
matching the directory; at most 10,000 entries of 1,024-byte names), the
OOXML/ODF part check over every XML part, a PDF name scan over the body and
completely decoded object streams (total inflate cap four times
`min(uploadBytes, fileBytes)`), and an svg prolog scan. The write view decodes strict base64 after the path and access
checks, measures size before and after decoding, judges content facts as a
non-Markdown file, then runs the content check before the writer. No XML
parser among the dependencies, so the svg root is a tested scan.

Verification: `src/upload/upload.test.ts`, `src/upload/review.test.ts`
`src/upload/pdf-hostile.test.ts` and `src/upload/office-hostile.test.ts`
(all platforms),
`src/e2e.uploads.test.ts` (Linux, through the MCP server), config, explain
and server tests; `make verify`; the Linux suite through the t14 helper.

Risks: PDF and Office checks are heuristics; exploits of viewer flaws are
not caught, and loosely checked media signatures admit other content after
their prefix (README says so).

## Run log

- Scope grew twice during implementation on owner decisions relayed by
  the coordinator: the safe-type allowlist with deep checks, then svg,
  html and css allowed as never-rendered data with a nosniff guard and the
  `.obsidian/` check.
- Codex final recheck (c141a89..1530cc8), fixed in round C:
  - C1: cross-reference rows are judged as read, nothing kept per row,
    each charged 8 work before it is read; 2292 system PDFs unchanged.
  - C2: table calculated-column and totals-row formulas, `cfvo` values
    and form control `fmla*` links get the external-formula check.
  - C5: a style element's css runs to the later of its HTML and XML end
    tags; `</styles>` or `</x:style>` no longer ends it early.
  - C2 follow-up (coordinator): formula locations are one schema-derived
    table; OpenDocument formatting and color-scale entry values, any
    `value` typed `formula`, form control `linkedCell` and
    `listFillRange`, and shape `textlink` are checked.
  - C5 follow-up (coordinator): style css is one range from the first
    start to the last end any reader accepts, so a prefixed range,
    commented or CDATA end tags and nesting no longer hide css.
  - C2 follow-up (coordinator): every `value` and `val` attribute gets
    the formula check, so a duplicate `type` or an unlisted entry element
    no longer hides a threshold formula.
  - C5 follow-up (coordinator): style css is also checked as XML reads
    it (comments and processing instructions dropped, CDATA unwrapped),
    so markup splitting a keyword no longer hides it.
  - C5 follow-up (coordinator): a style element may hold no markup, only
    its own end tag after its css; replaces the range and XML-text reads.
  - C5 follow-up (coordinator): css starts after the start tag's `>`,
    read honoring quotes (`<` or a quoted `>` refuses); each character is
    scanned once; any other `<` in style refuses.
  - C4: an svg type on a non-svg name refuses (OOXML content type, ODF
    manifest), image relationships may not target XML, ODF members are
    sniffed for svg and gzip members refuse; calibration samples pass.
  - C3: a file moved to another extension passes that extension's content
    check (upload or script check), refused with a fixed message.
  - C4 follow-up (coordinator): an ODF member of no checked kind must be
    empty, the mimetype, or a known raster or metafile by signature, so
    UTF-16, NUL-interleaved or compressed svg refuses; `.rdf` reads as XML.
- Codex final recheck 2 (1530cc8..e915a66), fixed in round D:
  - D1: the PDF name sweep stops once the work is spent, and each `/URI`
    value's comments are walked once; 2292 system PDFs unchanged.
  - D2: relationship parts are OOXML `_rels/*.rels` only, with their type
    and a `Relationships` root; OpenDocument inline image data must be a
    known picture, decoded within the budget.
  - D4: a compressed cross-reference entry must name its own object at
    its index, so the URI a reader loads is one the check resolved; a
    decoded stream's `/Length` must resolve and not be given twice;
    2292 system PDFs unchanged.
  - D5: a formula naming another document (`'<url>'#`) refuses; xht,
    xhtml, xml and extensions configured as css, html or xml get the
    script check on every text write.
  - D5 review: a `'` escape in a structured reference could move where
    the quote-aware reader starts a string; the function and `|` tests
    now also run on the `"`-only stripped form, either match refusing.
  - Security review: INDIRECT builds a reference to another document
    from any text, a cell's included, so it refuses as an external
    function.
- Codex final recheck 3 (e915a66..80afe0a), fixed in round E:
  - E1: object streams sharing a number merge their member numbers as
    they decode, so each compressed row is one lookup; 2292 system PDFs
    unchanged.
  - E2: a relationship part's root must be `Relationships` in the OPC
    relationships namespace.
  - E3: each stream's first `endstream` is found in one forward pass,
    not searched per stream.

## Independent review

Reviewer: Claude (independent reviews review-s6 to review-s6d, review-fix-b); Codex (release review, another model family)
Verdict: accepted

Evidence, in the session workspace: `review-s6*.md`, Codex `u1.md`,
`u2.md` and `v.md` triaged in `codex-triage.md`, `review-fix-b.md`.
Another model family also gave a second opinion on the first series.
Not run: another family's review of fix rounds B and B2 (Codex at its
spend cap, Gemini out of quota until about 2026-12-23, Grok at its free
limit); Claude reviewed round B, and round B2 had an automated security
review. The owner's merge decision covers this gap.

- Security review of the first series found PDF layers past the limit,
  white space after `stream`, non-image Office embeddings and external
  `.rels` targets; an independent review (`review-s6`) found eight more:
  undecoded filters, abbreviations and predictors hiding object streams,
  ZIP parser differentials (second end record, unlisted local entries),
  never-listed types written through text create, XML character
  references hiding content types, unscanned DDE, ODF events and PDF
  remote actions, svg read as an image, an inflate budget not capped by
  `fileBytes`, weak signatures and bidi characters in names. Each has a
  "PRD-001.R65 review" regression test that failed before its fix.
- A second opinion from another model family found PDF streams placed by
  `/First`, `/F` or `/DP` or behind a shadowing header, external
  hyperlink relationships used as images, UTF-16 or non-UTF-8 XML,
  comment openers in CDATA, DDE matched across fields, relationship-typed
  OLE parts outside `embeddings/`, case folding gaps and quadratic parse
  paths; fixed the same way. Left as decided: the raw `/AA` scan and the
  DOCTYPE refusal, which refuses manifests naming a DTD.
- The automated security review then required: containers also by
  `/N`, `/Extends`, `/W` or a cross-reference pointer, every other Flate
  stream scanned as far as it inflates; Office parts judged by declared
  content type, only XML and raster parts, relationship targets relative
  inside the package and naming such parts, `afChunk` refused; ODF links
  inside the package; the never list on every path segment; bidi controls
  by `\p{Bidi_Control}`. Each has a regression test that failed before.
- Calibration on real files (coordinator decision): emf, wmf, svg, vml,
  printer settings and embedded fonts allowed under their declared types
  and places; package-rooted and dangling internal targets allowed;
  ODF templates may be relative or `file:///`; `/N` no longer marks a
  container; the loose PDF scan skips font and image data. References
  with control characters, edge white space or a ":" before the first
  "/" refuse. Positive tests cover each.
- Review of the calibration: a relationship's existing target must fit
  its type (printer settings, fonts, images only under their own types);
  VML `src`/`href` stay inside the package and macro bindings (FmlaMacro,
  any macro-named element or attribute, macro sheets) refuse. Custom XML
  skips link checks only as plain data reached by custom XML
  relationships; every `*href`/`*src` attribute is checked, VML URL-like
  values refuse; svg `#id` fragments and `data:` images pass.
- Review `review-s6b`: a backtracking header pattern (seconds on 66
  bytes), object streams nested in object streams left unscanned. PDF
  headers, dictionaries and font references are now found by linear
  lexers; containers decode recursively to four levels. It also found a
  quadratic DDE field scan (19 s), remote-load fields, macro sheets,
  add-ins, unsafe hyperlink schemes, an eager tag list (+569 MB), and real
  media, HD Photo, tif, svg DOCTYPE, signature and chart-workbook content
  refused; fixed with a linear field scan, lazy capped tags and the
  rules above. Its automated review then required a safe-field allowlist
  instead of a denylist, nesting only inside IF, = and COMPARE (simple
  fields included), empty names refused, and Word's own tokenizing of
  switches. Each has a
  regression test that failed before; the timing
  guards hung. A textutil odt names `Manifest.dtd` and stays refused.
- Review `review-s6c` approved the Office checks and found a quadratic
  PDF scan and readers splitting objects differently from the checker;
  streams are now framed in one pass, objects close only at a parsed
  `endobj` and any split refuses. Review `review-s6d` approved both and
  found inflate calls uncharged (8 MiB: 10.4 s, 2.4 GB); each call now
  costs 4 KiB of work, with a 1 MiB allowance per file so 72 real PDFs
  pass (343 ms, +217 MB).
- Codex release review (`codex-triage.md`, agent B), one line per fix:
  - F6: svg, html, htm and css that run script are refused on every
    write route (create from bytes or content, edit result) and as svg
    parts of Office files; every `<` and `=` is read wherever it stands.
  - sec-review DTD: the script check refuses a DTD internal subset and
    entity or attribute-list declarations, so an entity cannot expand to
    script after it on text writes.
  - F11: every OpenDocument member inflates within the budget, svg
    members checked as svg; the template-link half was already enforced
    (`isTemplateHref`, tested in review.test.ts).
  - F7: an attribute the check reads, named twice under two prefixes,
    refuses; `xmlns:` declarations are no longer read as attributes.
    Scoped to looked-up names: `<p:sldId id r:id>` and ODS
    `office:value-type` beside `calcext:value-type` are real.
  - F8: spreadsheet connections, query tables and OpenDocument data
    sources refuse, as do formulas calling external functions or using
    DDE's `|` form. Not done: an ODF external sheet reference
    (`'file:///...'#$Sheet1.A1`) is not refused.
  - F9: PowerPoint hyperlink actions are allowlisted (show jumps,
    custom shows, media, none); external relationships to relative paths
    refuse, fragments apart.
  - F17: an ADDIN payload refuses any scheme but http and https
    (`mailto:` included); a colon followed by white space is prose.
  - F12: a Unicode Path extra field refuses, as do extra fields that
    differ between the headers; Microsoft padding (0xa220, local only in
    the Apple-written xlsx calibration files), NTFS, Info-ZIP time and
    owner fields are ignored in that comparison.
  - F18: the ZIP fixtures carry one defect each (flags differing only in
    the directory; a second end record in the comment, no gap) and assert
    the specific refusal.
  - F16: the officeDocument relationship must name one existing part of
    the main type; duplicate content types and relationship ids refuse.
    Test helpers now build a real main part and `_rels/.rels`.
  - F35: Flate containers accept `/Predictor 1` and an empty
    `/DecodeParms`; TIFF predictor 2 still refuses.
  - F31: a `/URI` value the check cannot read refuses; `+2 0 R` and
    `2.0 0 R` resolve as pdf.js reads them.
  - F33: object-stream pairs are read by the PDF lexer, exactly `/N`,
    bounded, ascending, before `/First`; a mismatch refuses.
  - S1 (security review): `/W` beside `/N`, `/First` or `/Type /ObjStm`
    refuses; an object stream is read by `/Type` alone.
  - F34: names inside strings of framed objects are text; font programs
    are exempt only through a `/FontDescriptor` reference.
  - sec-review 1-3: string spans come only from tokenizer-framed objects;
    a span holding `endobj`, `xref` or `trailer` cancels skipping;
    `/Encrypt` counts everywhere.
  - F32: a failed inflate is re-measured under fourfold limits and its
    output charged to the budget.
  - F30: `endstream` and `endobj` count only as whole tokens; an indirect
    `/Length` must place the framed `endstream`.
  - F29/F36: the last `startxref` must lead to readable sections whose
    in-use entries resolve; Quartz offset-0 entries are free; a file with
    no readable section passes only with each object defined once and no
    object or xref streams. 2292 system PDFs: results unchanged.
  - Accepted (u2.8): AcroForm fields without actions are inert; AC-7's
    enumerated names stay the rule.
- Review `review-fix-b` of that round, fixed in round B2:
  - H1: a PDF entry pointing at an object header hidden in another
    object's string (`5 000000 obj`, `00000000005 0 obj`) refuses; one
    header parser with one digit rule serves the sweep and the
    cross-reference check, and no section or entry may start inside a
    skipped string. Its automated security review added: a string
    holding `obj` cancels skipping, whether or not the table resolves.
    2292 system PDFs: results unchanged.
  - M1: a markup token inside a quoted value or text no longer hides an
    attribute after a quote or `<` (refresh, animated link or handler,
    style css); value reads are capped at four times the text.
- Review `review-a2-b2` of round B2, fixed in round B3:
  - N1: a header in a comment (`%a5 0 obj`) opened a hex string a
    lenient reader ran into another object's string, so pdf.js ran
    JavaScript the sweep took as text. Fixed as a class: every byte,
    strings and comments included, raw and decoded, is scanned for
    active names; the string-skipping machinery is gone. 2292 system
    PDFs: results unchanged (0 newly refused).
  - N2 (Low): glob-cache memory per selector, in the plan backlog's
    request limits item.

## Outcome

Accepted. Each item checked against `git diff 838d621..HEAD` and the
tests named; `src/e2e.uploads.test.ts` runs on Linux only:

- [x] AC-1: e2e.uploads.test.ts "png, jpg, gif, webp, pdf, docx, odt, svg
  and html uploads are written, audited and read back byte for byte".
- [x] AC-2: e2e "takes exactly one of content or bytes" and "refuses bad
  base64 ..."; upload.test.ts "decodes only canonical standard base64".
- [x] AC-3: upload.test.ts "every signature-checked sample passes and
  fails under another type"; e2e signature mismatch.
- [x] AC-4: e2e "... an upload past bounds.uploadBytes"; config.test.ts
  "uploads default to 2 MiB within a 3 MiB request, which a maximal
  upload's base64 fits".
- [x] AC-5: upload.test.ts disjoint lists and narrowing; config.test.ts
  `uploadTypes` problems refuse the start; review.test.ts never list on
  create, edit and move targets, code bundle folders, bidi controls.
- [x] AC-6: upload.test.ts and review.test.ts Office cases;
  office-hostile.test.ts fields, macro sheets, add-ins, templates,
  hyperlinks, real content passing, XML parts capped, linear scans.
- [x] AC-7: upload.test.ts PDF; pdf-hostile.test.ts linear lexer up to the
  upload limit, open streams at 2 and 8 MiB under 2 s, nesting four deep,
  framing, cross-reference chain (F29, F36, H1), names in strings
  (N1); mcp/tools.test.ts "an svg is read back as text".
- [x] AC-8: upload.test.ts UTF-8 and svg root; active.test.ts;
  write-view.test.ts "html, svg and css written from content or by an
  edit hold nothing that runs script".
- [x] AC-9: e2e "a type outside uploadTypes, an existing name and an
  access-rule denial are refused" and ".obsidian/" case.
- [x] AC-10: e2e "the audit log never holds upload content" and refusals
  "with the reason"; write-view.test.ts audit record.
- [x] AC-11: server.test.ts "every response is JSON marked nosniff".
- [x] AC-12: explain.test.ts "create of an upload type is allowed by
  type".
- [x] AC-13: diff.test.ts upload-type-added and hash; accepted.test.ts
  upload set; cli.commands.test.ts "a state recorded before uploads ...
  asks for an ack".

The negative scope's "no bounds in `diff`" was reversed by the
coordinator (codex F25): raised bounds and added origins widen, as
incorporated from CHG-003. Not done, in the plan backlog's content type
item: an OpenDocument external sheet reference (F8), and no script
check for xml or xht written as text (F6). Deny-biased by design: svg
with `foreignObject` and markup-shaped prose refuse; HYPERLINK and IMAGE
formulas refuse.
