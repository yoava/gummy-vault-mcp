# CHG-003 — Binary create: attachments through MCP

**Status:** incorporated (2026-12-17)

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
    under create's rules (R34, R37, R60, R63, ADR-003 G10), audited with
    the byte count and media type and never the content.
  - The server shall accept an upload only for an extension on its
    built-in safe-type allowlist that `types` maps to one of that type's
    media types and, when `uploadTypes` is set, that `uploadTypes` names.
  - IF `uploadTypes` names an extension that is not uploadable, THEN the
    server shall refuse to start.
  - WHERE a configuration in the 0.1 grant format sets no `uploadTypes`,
    the server shall accept no upload.
  - The server shall never write a file whose name has a script,
    macro-enabled, add-in or legacy binary Office, archive, disk image,
    installer, executable, interpreter script or shortcut extension, by
    create from `content` or `bytes`, edit or move, whatever `types` or
    `uploadTypes` list.
  - IF a write's target name holds a bidirectional control character, or
    a folder it makes or moves ends in a macOS bundle extension that runs
    code, THEN the server shall refuse the write.
  - WHEN the server refuses an upload, the server shall leave the vault
    unchanged and answer and audit a reason the caller can act on.
  - IF the bytes are not strict standard base64, or decoded exceed
    `bounds.uploadBytes` or `bounds.fileBytes`, THEN the server shall
    refuse the create.
  - IF the decoded bytes lack their type's signature, are not valid UTF-8
    for svg, html, htm or css, or are an svg without an `<svg>` root
    element, THEN the server shall refuse the create.
  - IF svg, html, htm or css written from `bytes`, from `content` or as an
    edit's result, or an svg part of an Office file, holds what runs
    script or navigates once a browser opens it (a script, frame, plugin,
    base, handler, portal or foreignObject element, an xml-stylesheet
    instruction, an event handler, form action or refresh, a
    `javascript:`, `vbscript:` or HTML `data:` URL, a DTD internal subset
    or entity or attribute-list declaration, a control character, or a
    css expression, behavior or binding), THEN the server shall refuse the
    write.
  - IF an Office upload (docx, xlsx, pptx, odt, ods, odp) is not a
    strictly structured ZIP whose local entries match its central
    directory one to one and contiguously, lacks the main part its
    extension names, or has an XML part that is not UTF-8 or holds a DTD
    or entity declaration, a part of a kind its declared type and place do
    not permit, a relationship to a part its type does not fit, or a link
    outside the package, THEN the server shall refuse the create.
  - IF an Office upload carries a macro, a macro sheet, a VBA project,
    ActiveX, an add-in, an attached template, an OLE object or altChunk,
    an embedded part that is neither an image nor an xlsx or docx passing
    this check one level deep, an external relationship other than a
    hyperlink, an external hyperlink to anything but an http, https or
    mailto URL, a PowerPoint action other than a slide jump, custom show,
    media or none, a Word field not on the safe-field list or nested in
    any but IF, = or COMPARE, an ADDIN field payload holding a link other
    than http or https, an external workbook link, a spreadsheet
    connection, query table or data source, a formula calling WEBSERVICE,
    RTD, CALL, REGISTER, DDE, IMAGE or HYPERLINK or using DDE's `|` form,
    an XML part over 1,000,000 tags, or an OpenDocument event listener,
    script, macro folder, OLE object, applet, plugin or DDE link, THEN the
    server shall refuse the create.
  - IF a PDF upload names, outside strings and font and image data,
    JavaScript, a launch, remote or embedded go-to, submit-form or
    import-data action, additional actions, embedded files, rich media,
    XFA or a `javascript:` URI, holds a URI value the check cannot read,
    is encrypted, has an object or cross-reference stream that does not
    decode completely or object streams nested more than four deep, has a
    cross-reference chain from its last `startxref` whose in-use entries
    do not all resolve to object headers outside strings, has no readable
    chain while it defines an object twice or holds object or
    cross-reference streams, or has streams or object headers that PDF
    readers could frame differently, THEN the server shall refuse the
    create.
  - IF a check would inflate more than four times `min(bounds.uploadBytes,
    bounds.fileBytes)` or exceed its fixed work per byte read, THEN the
    server shall refuse the create.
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
- **PRD-001.R64** — Explain and diff.
  - Before: `diff` lists every widening between two configurations; a
    reloaded configuration that widens loads only with the
    acknowledgement `diff` printed for it.
  - After: unchanged, plus: the server counts as a widening, beside each
    structural widening of the rules, writes turned on, a type added to
    `types` or served as another media type, an extension newly
    uploadable from `bytes`, a raised `bounds.fileBytes`,
    `bounds.responseBytes`, `bounds.requestBytes` or effective upload
    bound `min(bounds.uploadBytes, bounds.fileBytes)`, an origin added to
    `http.origins`, and any change of `root`, `cloudflare.teamDomain` or
    `cloudflare.audience`; a setting the last accepted state lacks reads
    as none or zero; the acknowledgement also gates a start.
  - Reason: each of these lets a caller reach files, uploads or requests
    the accepted configuration refused, so reusing its acknowledgement
    would admit them unseen.

## REMOVED requirements

None.

## Design and migration impact

- Decisions (coordinator, binding, recorded here): no new tool; `create`
  takes exactly one of `content` or `bytes`. The safe-type allowlist, the
  never list and the code-bundle folder list live in one module
  (`src/upload/types.ts`), tested disjoint: png, jpg, jpeg, gif, webp,
  avif, heic, bmp, tiff, pdf, docx, xlsx, pptx, odt, ods, odp, mp3, m4a,
  wav, ogg, flac, mp4, mov, webm, svg, html, htm, css. The never list
  covers scripts (js, mjs, cjs, xhtml, svgz), shortcuts, executables,
  installers, archives, disk images and macro-enabled, add-in or legacy
  binary Office files, for file names; a folder refuses only for a macOS
  code bundle extension (app, framework, kext and the like). svg, html,
  htm and css created from `content` follow the text-type rule, not
  `uploadTypes` (owner decision). Images, audio and video get a signature
  check only. svg, html, htm and css pass a script check on every write
  route: refused, never sanitized, and stored as written when they pass;
  the server serves no pages. Office packages get a strict, bounded ZIP
  parse (one end record, local entries matching the central directory one
  to one in name, flags, method, CRC, sizes and extra fields, contiguous,
  no Unicode Path field) and a scan of every XML part with references
  decoded, no new dependency; presentation media, HD Photo, signatures,
  printer settings, embedded fonts and a chart's embedded xlsx pass under
  their declared types and places. PDFs get a physical sweep: every byte
  scanned, object streams decoded completely (Flate with no parameters,
  predictor 1 or a PNG predictor) to four levels, every other zlib stream
  inflated and scanned as far as it decodes except image and font data,
  and the cross-reference chain resolved. Every scan over upload bytes is
  linear: no pattern with nested or overlapping quantifiers runs on them,
  and the PDF and markup checks carry a work budget. A heuristic, not
  antivirus. `.obsidian/` stays unwritable through the existing
  dot-segment built-in.
- Public contract: the MCP `create` schema gains optional `bytes`, and
  `content` becomes optional; a client sending `content` sees no change.
  AGENTS.md requires an accepted ADR for a public contract: owner decides
  whether ADR-002 is amended or this change suffices.
- Configuration: new optional `uploadTypes`, new `bounds.uploadBytes`
  (default 2 MiB); the `bounds.requestBytes` default rises from 1 MiB to
  3 MiB so a maximal upload's base64 (2,796,204 bytes) and envelope fit.
  `DEFAULT_TYPES` is unchanged, so a rules-format file without
  `uploadTypes` allows uploads of png, jpg, jpeg, gif, webp and pdf; a
  0.1 grant-format file without it loads with none, and `migrate-config`
  writes `uploadTypes: []`; `uploadTypes: []` turns uploads off.
- Change safety: the accepted state records the upload set, `fileBytes`,
  the effective upload bound, `responseBytes`, `requestBytes` and
  `http.origins`; a state recorded before reads them as none or 0, so the
  first start after the upgrade asks for an acknowledgement.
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
