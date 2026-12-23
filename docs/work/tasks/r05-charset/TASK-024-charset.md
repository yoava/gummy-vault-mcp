---
status: active
release: r05-charset
number: 024
size: S
prd: PRD-001.R65
---

# TASK-024 — Refuse markup that declares a legacy charset

## Spec

A browser decodes markup with the charset it declares, so it reads other text
than the UTF-8 checks did (PRD-001.R65).

- AC-1: Markup whose meta declares a charset other than utf-8 or utf8, in the
  forms the WHATWG prescan reads, is refused with a message naming the fix.
- AC-2: A UTF-8 declaration, no declaration, and `charset=` outside a meta tag
  pass.
- AC-3: A UTF-16 or UTF-32 byte order mark is refused.
- AC-4: An XML declaration `encoding` other than UTF-8 is refused.
- AC-5: A css file whose opening `@charset` names another encoding is refused.
- AC-6: A `<link>` or `<script>` charset other than utf-8 is refused.

## Scope

`src/upload/charset.ts`, `active.ts`, `active.test.ts`, README, CHANGELOG,
plan.

## Plan

Read every `<meta` wherever it stands, attributes as the prescan reads them,
values with character references decoded. No new dependency. Stricter than a
browser: every repeated attribute counts, an empty value and UTF-8 aliases
such as `unicode-1-1-utf-8` refuse.

## Run log

- AC-3 needed no code: upload refuses such bytes as not UTF-8, and a move to
  markup refuses their NUL characters.

- AC-5: style elements and attributes pass an `@charset`: CSS Syntax 3
  "determine the fallback encoding" reads a style sheet's byte stream, and
  theirs is the already decoded document. Only an opening `@charset` is read,
  as a browser honors no other.
- AC-6: a script's charset needs no code: the element already refuses.
- `content` charset: space is any character up to U+0020, as Blink's
  ExtractCharset reads it.
- `<meta charset=utf-8/>` stays refused: an unquoted value ends only at tab,
  line feed, form feed, carriage return, space or `>`, so the label is
  `utf-8/`, which is no valid label, and a browser falls back to a legacy
  default encoding.
- A meta or link in a comment or value stays refused: telling them apart
  needs an HTML parser.
- The attribute reader is separate from `valueAt` and `startTagEnd` in
  `active.ts`: it follows the prescan's rules, not the stricter reading those
  take.

## Independent review

Claude-only (Fable), three rounds: a control character around `=` in a
meta `content` charset and a `<link charset>` were fixed; approved with
nits. The kept `<meta charset=utf-8/>` refusal is recorded above. No
other-family review: Gemini's quota and Codex's spend cap were reached.

## Outcome

Pending
