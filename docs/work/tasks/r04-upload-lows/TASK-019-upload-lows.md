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

- AC-1: an `href` or `xlink:href` holding a `data:` URL, whatever its media
  type, refuses on every element but `a` and `area` (an svg `use` or `image`
  of `data:image/svg+xml` loads a document). An `https:` or fragment-only
  `use` href, an anchor, and a `data:` image in `src` still pass.
- AC-2: every extension and media type a browser or a server's preview may
  render as markup gets the markup check. Extensions: svg, html, htm, shtml,
  shtm, xht, xhtml, xml, xsl, xslt, rss, atom, rdf, mml. Media types:
  `text/html`, `text/xml`, `application/xml`, `text/xsl`,
  `text/x-server-parsed-html`, `text/xml-external-parsed-entity`,
  `application/xml-external-parsed-entity` and any `+xml` type.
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
  (active.test.ts, review.test.ts) now use a file link, as AC-1 refuses them.
- One fixture (`<set x='y http-equiv=z'...>`) now names `title` so it
  still reaches the `attributeName` refusal it tests.

## Independent review

## Outcome
