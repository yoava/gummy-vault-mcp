---
status: active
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

- AC-1: an inline `data:` URL passes only by type, any case; a missing type
  refuses. In css `url()` (`style` elements and attributes, presentation
  attributes): a raster image (`image/png`, `jpeg`, `gif`, `webp`, `avif`,
  `bmp`, `x-icon`, `vnd.microsoft.icon`), `font/*`, `application/font-*` and
  `application/x-font-*`; svg and everything else refuse. In an attribute:
  a raster image (png, jpeg, gif, webp) passes only on svg `image` and
  `feImage` (`href`, `xlink:href`), html `img` (`src`, `srcset`) and a
  `link` whose `rel` is exactly icon, shortcut icon or apple-touch-icon;
  `audio/*` and `video/*` pass only in the `src` of `audio`, `video`,
  `source` and `track`. Every other non-anchor `href` or `src` (`use`,
  `pattern`, other `link` rels), and any other loading attribute, refuses
  any `data:` URL, as an inline data URL and not an external resource. An
  anchor's `data:` href is judged as before. A `use` with an `https:` href
  refuses, as before; a fragment-only `use` href and an anchor pass.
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

## Independent review

## Outcome
