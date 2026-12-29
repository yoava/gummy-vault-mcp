---
status: active
release: r05-invisible
number: 053
size: S
prd: PRD-001.R62
---

# TASK-053 — Match property names, values and tags however they are written

## Spec

TASK-051 covered the variation selectors in property values; `fold` drops
U+FE0F but keeps every other invisible character, so a restriction on a
property name or a tag still missed those spellings.

- AC-1: a property name or value, or a tag, that only looks the same as the
  rule's (`looseFold`: invisible and control characters, compatibility forms,
  spaces, hyphens, letter case, Turkish dotted I) is an unknown match, so the
  limit or deny applies, also under `not`; an upgrade opens no note.
- AC-2: a frontmatter key that only looks like `tags` or `tag` makes the
  note's tags unknown, and a tag cut at an invisible character is only a part
  of one, so it does not match as true. One whose end alone holds something
  invisible, or that a dash follows, is still that tag. A restriction also
  finds the tag as it is when it ends at any such place.
- AC-3: frontmatter holding a line end that only some YAML readers know has
  unknown properties and tags.
- AC-4: a test runs every kind of rule that names a word against every
  invisible character (of the 4,096 in plane 14, a sample) at the start,
  inside and at the end, both Unicode forms and each line ending; and
  examples of the other spellings and of what stays open.
- AC-5: no note makes the comparison take time or memory out of proportion to
  its size.

What stays open, since closing it needs guesses that would restrict ordinary
notes: other characters that look alike (letters of another or the same
script, a curly apostrophe, another sign for `#`, `/` or a comma), ones
Unicode does not count as invisible, a property inside another property, a
value with more text around it, a date written another way, a tag with markup
or an entity inside it or text right before its `#`, frontmatter whose first
line is not exactly `---`. Rules on a path or a name compare as a casefold folder does, so
full-width letters, other spaces and other hyphens make another name there.

## Scope

`src/view/fold.ts`, `src/policy/` (selectors, facts, tags, explain), their tests,
the README, ADR-003 and the changelog. Not: `fold` itself, which paths, search
and the accepted state also use.

## Run log

- Compared with 26ad6bb on 3.2 million random pairs of selector and note:
  none opened; the second reviewer found none in 12 million more. The slowest
  8 MiB notes found, each of millions of tags, take up to 4 s, where the same
  notes took up to 0.9 s, and 0.6 GB, before 0.35 GB. A note with over 100,000
  tags written another way has unknown tags instead.

## Independent review

Two reviews of an earlier form that covered U+FE0E only. A fresh Claude found
the other invisible characters and the carriage return; Codex, that folding a
tag before dropping the character composed another accent, so the facts now
keep both forms. All fixed. A second Claude review, of
the form for invisible characters found invisible letters before `#`, a cut
tag that matched as true, and the other spellings AC-1 now names; fixed. Its
second pass and an automatic check found a note of half-width voiced marks
that took quadratic time, a `#` behind an invisible character in frontmatter,
seen forms that the cache did not count, and complete tags taken for parts;
fixed. Its third pass found a rule missing a tag written with an unusual dash, and
an automatic check one followed by a dash; fixed, with a test that ends a tag
at every place it may. A separate Claude review of the final form: ready. It found a value of
over 128 marks that the change opened, a check no test covered and look-alikes
the README did not list; all three are settled here. Codex declined ways
around the rules, so this change is not reviewed by Codex.

## Outcome

Pending
