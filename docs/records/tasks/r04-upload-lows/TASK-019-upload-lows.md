---
status: closed
release: r04-upload-lows
number: 019
size: S
prd: PRD-001.R65
---

# TASK-019 — Refuse data uses, more markup types and http-equiv

## Spec

Three Low findings on the upload policy (plan backlog item 13, "upload
accepts" line; `r03/release-pass/slice-upload-policy.md` findings 2 to 4).
Governing: PRD-001 R65; ADR-003 (an extension's content check applies on
every write route). Where a reading is ambiguous, the check refuses.

- AC-1: inline `data:` URLs, in css and in attributes (any case), pass or
  refuse by these rules, as an inline data URL and not an external resource:
  A. the type is `image/*`, `font/*`, `audio/*`, `video/*`, `application/font*`
  or `application/x-font*` (0.3.0's list); any other type, a missing type
  and any `+xml` subtype but `image/svg+xml` refuse. B. A `#` anywhere in
  the URL (a fragment; `%23` is none) refuses in css, `href`, `xlink:href`,
  `src` and any attribute; in css the URL is the whole quoted string or
  unquoted token, in which a `)`, the other quote or an escape (`\29 `,
  `\22 `) does not end it, and `\23 ` is a `#`. C. `use` refuses every `data:` URL. D. A `link`
  passes data only when every `rel` is icon, shortcut icon or
  apple-touch-icon, decided once per tag. E. Any `data:` URL after `@import`
  refuses. F. Everything else, an anchor's `data:` href included, behaves as
  in 0.3.0; a `use` with an `https:` href refuses, a fragment-only `use`
  href passes.
- AC-2: every extension and media type a browser or a server's preview may
  render as markup gets the markup check. Extensions: svg, html, htm, shtml,
  shtm, xht, xhtm, xhtml, xml, xsl, xslt, rss, atom, rdf, mml, mathml, xbl, xul
  (mht and mhtml join NEVER_WRITE). Media types:
  `text/html`, `text/xml`, `application/xml`, `text/xsl`,
  `text/x-server-parsed-html`, `text/xml-external-parsed-entity`,
  `application/xml-external-parsed-entity`, `multipart/related`,
  `message/rfc822` and any `+xml` type.
- AC-3: `<meta http-equiv>` passes only for content-type, content-language,
  x-ua-compatible and content-security-policy (trimmed, any case); any other
  value, `x-dns-prefetch-control` included, refuses. refresh and Link keep
  their own messages.
- AC-4: README states each rule; CHANGELOG (Unreleased) names the new
  refusals.

## Scope

Expected: `src/upload/active.ts`, `src/upload/active.test.ts`,
`src/upload/review.test.ts` (fixtures that embedded `href="data:image/..."`),
`README.md`, `CHANGELOG.md`, `docs/current/plan.md` (remove the "upload
accepts" line of item 13).

Negative scope: the other item 13 findings and the PDF `startxref` work
(TASK-018). No new dependency, configuration key or public contract.

## Plan

One rule per AC in `active.ts`: data URLs join the `hrefs` list that
`hrefRefusal` already walks (so its tag-ending checks apply, and the message
stays "an external resource (href)"); the markup extension set and media type
set widen; `http-equiv` is checked against an allowlist. Tests first, each
failing on 7870b89; each rule reverted once to see its test fail. No new
regex; the scaling test gains a data-link shape. Newly refused uploads: a
svg or html that embeds an image through `href="data:image/..."` (not `src`)
or holds an unlisted `http-equiv` now refuses. Verification: tsc, eslint,
`make docs`, `git diff --check`, the touched tests, the full suite under a
scratch HOME; CI is the Linux gate. Review tier 1 (input parsing): one
adversarial round.

## Run log

- Existing fixtures that passed an svg `image` with `href="data:image/png"`
  (active.test.ts) used a file link under the first AC-1; see the fix round.
- One fixture (`<set x='y http-equiv=z'...>`) now names `title` so it
  still reaches the `attributeName` refusal it tests.

- Fix round (review: Medium, Low 2 to 5): AC-1 became the raster rule above,
  so the review.test.ts fixture change is reverted and an svg embedding a
  png passes again. The
  markup list gained xhtm, mathml, xbl and xul; mht and mhtml join
  NEVER_WRITE; `multipart/related` and `message/rfc822` are judged as
  markup. ehtml and `text/rdf` are left out: no primary source found that
  a browser renders them as markup.

- Second fix round (security review of RASTER_DATA): a raster data URL in
  an `href` or `src` now passes only on the elements above, decided once
  the start tag is known (`hrefRefusal`); css still passes any raster `url()`.
- Third fix round: raster-only regressed 0.3.0's inline fonts, audio and video.
  css `url()` passes raster (extended list), `font/*` and `application/(x-)font-*`;
  audio and video pass as the `src` of audio, video, source and track. Only svg
  is newly refused. Message now reads "of a type not allowed here".

- Fourth fix round (recheck: quadratic `isIconLink`, false refusals against
  0.3.0): the per-element raster and media table is replaced by rules A to F
  of AC-1; `isIconLink` runs once per tag; css fragments are found with one
  cached scan. Both quadratic shapes join the linear-time test.
- Fifth fix round (security review of the fragment rule): a `)` or the other
  quote inside a quoted css data URL ended the scan before its `#`. The
  fragment is now found by `cssFragmentRefusal`, which reads escapes with
  delimiters kept, ends a quoted URL at its own quote and an unquoted one at
  `)`, and reads each character once.

- Sixth fix round (recheck 2): the fragment check no longer depends on the
  spelling of `data:` (any case, entity or escape) in any attribute, nor on
  its location (the whole-text fallback runs it on the text and its decoded
  form); each css data URL is judged from its own start to its own end, with
  one cached scan per URL kind; a srcset candidate's `#` counts only in its
  own URL. No repro of the cross-URL carry-over was found at cd30043
  (seven shapes tried); the per-URL binding has a test anyway. A raw `#` in
  an inline svg refuses (fails closed): `%23`.

## Independent review

Reviewer: Claude Fable 5.2 (tier 1, adversarial; other-family review owed while Codex is capped), plus the automated security review on each push.
Verdict: accepted

- The review of 266f6c4 found nothing broken. It raised a Medium false refusal: refusing every `data:` href broke svg images that embed a PNG, and their Office parts. It also raised Lows: svg data reached through css and `img`, missing markup types, and changelog and AC wording.
- Recheck 1 (c7c0cf6) found a Blocker: a quadratic icon-link check. It also found false refusals against 0.3.0 from the raster-only rule. The design was reset to 0.3.0's types, refusing only document-loading routes (AC-1, A to F).
- Recheck 2 (cd30043) found a Blocker: an upper-case `data:` skipped the attribute fragment check. The automated review found the same Blocker, plus a quoted-url `)` bypass and a carried-over scan end; both were fixed before or in 217137e.
- Recheck 3 (217137e) accepted it: no cross-URL miss in 68 cases, linear time to 2.3 MB, no false refusal on typical pages. Its Low 1 (srcset split on JS `\s`, wider than HTML white space) is fixed in the closing tree with a test and a mutation proof. Low 2 (a `#` after `(data:` in prose, or an anchor to data with `#`, refuses) is accepted as fail-closed and named in the CHANGELOG. Low 3 (a raw `#` in inline svg) stays by decision, with `%23` documented.

## Outcome

- [x] AC-1: inline `data:` URLs pass only as 0.3.0's types, minus `+xml` other than svg. A fragment, data on `use`, data on a non-icon `link` and `@import` data refuse. Judged case-insensitively in css and attributes.
- [x] AC-2: the added markup extensions and media types are judged as markup; mht, mhtml, `multipart/related` and `message/rfc822` are never written.
- [x] AC-3: `<meta http-equiv>` passes only for the four inert values.
- [x] AC-4: README and the CHANGELOG state each rule and every new refusal.
