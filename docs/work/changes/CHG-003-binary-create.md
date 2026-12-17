# CHG-003 — Binary create: attachments through MCP

**Status:** draft

## Intent

`create` writes only text types, so a client cannot add an image or
document a note embeds with `![[file.png]]`; `read` already returns such
files as base64. The owner asked (2026-12-17) for uploads of images, PDF,
Office and other files, safe to upload: no scripts or malicious files; then
for svg, html and css as stored files that are never rendered, js still
refused, and no writes under `.obsidian/`. Canonical PRD: PRD-001.

## ADDED requirements

- **PRD-001.R65** — Upload files. Priority: P1.
  - WHEN writes are enabled and a caller creates a file with base64
    `bytes` instead of `content`, the server shall write the decoded bytes
    under create's rules (R34, R37, R60, R63, G10), audited with the byte
    count and media type and never the content.
  - The server shall accept an upload only for an extension on its
    built-in safe-type allowlist that `types` maps to that type's media
    type, narrowed by the optional `uploadTypes`; configuration shall not
    widen the allowlist.
  - `diff` and the start ack (R64) shall report each extension that newly
    enters the effective upload set as an `upload-type-added` widening; an
    accepted state recorded without an upload set reads as none.
    Raising the effective upload bound, `min(bounds.uploadBytes,
    bounds.fileBytes)`, is an `upload-bytes-raised` widening, since it
    admits uploads the old bound refused; an accepted state recorded
    without it reads as 0.
  - The server shall never write a script (js, mjs, cjs, xhtml), a
    macro-enabled Office type, an archive, an executable or a shell or
    interpreter script, by create from `content` or `bytes`, edit or move
    target, whatever `types` or `uploadTypes` list; `uploadTypes` governs
    writes from `bytes` only.
  - The server shall refuse any write whose target name holds a
    bidirectional control character, or any of whose segments has a
    never-written extension.
  - IF the bytes are not strict standard base64, exceed
    `bounds.uploadBytes` or `bounds.fileBytes` decoded, lack their type's
    signature, are not valid UTF-8 for svg, html or css, are an svg without
    an `<svg>` root element, are an Office package that is not a strictly
    structured ZIP, has an XML part with a DTD, a part that is not
    declared XML, an image matching its signature, printer settings or an
    embedded font in its folder, a relationship to a part its type does
    not fit, a macro binding, or a link outside the package,
    carries a macro, a macro sheet, an add-in, an attached template,
    ActiveX, an embedded part that is neither an image nor a passing xlsx
    or docx one level deep, an external non-hyperlink relationship, a
    hyperlink to a scheme other than http, https or mailto, a Word field
    not on the safe-field list or nested in any but IF, = or COMPARE, an XML part
    over 1,000,000 tags, an external
    workbook link or an OpenDocument event listener or
    script, or is not the kind its extension names, or are a PDF whose body
    or object streams name JavaScript, a launch, remote go-to, submit-form
    or import-data action, additional actions, embedded files, rich media,
    XFA or a `javascript:` URI, that is encrypted, whose object or
    cross-reference stream cannot be decoded completely, or that nests
    object streams more than four deep, or a check that
    inflates past four times `min(bounds.uploadBytes, bounds.fileBytes)`,
    THEN the server shall refuse the create, unchanged, with a reason the
    caller can act on.
  - The server shall return an svg from `read` as text, never as an image.
  - The server shall return vault content only inside JSON MCP responses
    marked `X-Content-Type-Options: nosniff`, never as a page.

## MODIFIED requirements

- **PRD-001.R50** — Content type check.
  - Before: IF a file's content does not match the media type its extension
    gives, THEN the server shall deny the file.
  - After: unchanged; scope note: R65 applies this check at upload, to the
    decoded bytes, for every allowlisted type with a known signature. R50
    for files already in the vault stays P2.
  - Reason: an upload is the one point the server can refuse mislabeled
    content before it exists.

## REMOVED requirements

None.

## Design and migration impact

- Decisions (coordinator, binding, recorded here): no new tool; `create`
  takes exactly one of `content` or `bytes`. The safe-type allowlist and
  the never list live in one module (`src/upload/types.ts`), tested
  disjoint: png, jpg, jpeg, gif, webp, avif, heic, bmp, tiff, pdf, docx,
  xlsx, pptx, odt, ods, odp, mp3, m4a, wav, ogg, flac, mp4, mov, webm, svg,
  html, htm, css. The never list covers scripts, shortcuts, executables,
  installers, archives, disk images and macro-enabled, add-in or legacy
  binary Office files, for file names; a folder refuses only for a macOS
  code bundle extension (app, framework, kext and the like). svg, html, htm and css
  created from `content` follow the text-type rule, not `uploadTypes`
  (owner decision). Images, audio and video get a signature check only.
  Office packages get a strict, bounded ZIP parse (one end record, local
  entries matching the central directory one to one, contiguous) and a
  scan of every XML part with references decoded, no new dependency;
  presentation media, HD Photo, signatures and a chart's embedded xlsx
  pass under their declared types and places. PDFs
  get a name scan of the body and of object streams decoded completely
  (Flate with an optional PNG predictor), recursively to four levels;
  other streams are not decoded, since dictionaries live only in the body
  or object streams. Every scan over upload bytes is linear: no pattern
  with nested or overlapping quantifiers runs on them. A heuristic,
  not antivirus. svg, html and css are stored unsanitized and
  never rendered; the server serves no pages. `.obsidian/` stays unwritable
  through the existing dot-segment built-in.
- Public contract: the MCP `create` schema gains optional `bytes`, and
  `content` becomes optional; a client sending `content` sees no change.
  AGENTS.md requires an accepted ADR for a public contract: owner decides
  whether ADR-002 is amended or this change suffices.
- Configuration: new optional `uploadTypes`, new `bounds.uploadBytes`
  (default 2 MiB); the `bounds.requestBytes` default rises from 1 MiB to
  3 MiB so a maximal upload's base64 (2,796,204 bytes) and envelope fit.
  `DEFAULT_TYPES` is unchanged, so an existing deployment with writes on
  gains uploads of png, jpg, jpeg, gif, webp and pdf only; `uploadTypes: []`
  turns uploads off.
- Audit: a create record gains `mediaType`.
- `explain` treats create of an upload type as allowed by type.
- Rollback: revert the commit; uploaded files stay as ordinary vault files.
- Documentation: README Uploads and Upload safety sections,
  `examples/uploads.example.yaml`.

## Incorporation

Approval folds these deltas into the canonical PRD in `docs/current/product/`
without renumbering unchanged requirements, and `make close DOC=<this file>`
moves this delta to `docs/records/changes/`, both in the approval commit. An
accepted requirement never lives outside the PRD.
