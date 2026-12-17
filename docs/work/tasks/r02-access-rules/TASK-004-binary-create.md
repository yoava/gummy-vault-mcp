---
status: active
release: r02-access-rules
number: 004
size: M
prd: PRD-001.R65, R50 (draft CHG-003)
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
  the two lists are disjoint.
- AC-6: Office packages with a VBA project, ActiveX, a runnable embedding
  or macro-enabled content types, a malformed central directory, or the
  wrong kind are refused; inflation is capped.
- AC-7: A PDF naming JavaScript (raw, escaped or in a compressed stream), a
  launch action, embedded files, rich media or XFA, encrypted, with an
  undecodable filter, a damaged stream, or inflating past its cap is refused.
- AC-8: svg, html and css must be UTF-8; an svg needs an `<svg>` root.
- AC-9: An existing name, an access-rule denial, and any write under
  `.obsidian/` (create text and bytes, edit, move into, delete) are refused.
- AC-10: The audit log never holds upload content; refusals carry the reason.
- AC-11: Every HTTP response is JSON with `X-Content-Type-Options: nosniff`.
- AC-12: `explain` treats create of an upload type as allowed by type.

## Scope

Expected files: `src/upload/` (types, base64, check, zip, office, pdf, svg,
refusal, testing, tests), `src/view/write-view.ts`, `src/view/tools.ts`,
`src/view/caller-view.ts`, `src/mcp/tools.ts`, `src/http/handler.ts`,
`src/http/testing.ts`, `src/config/config.ts`, `src/contracts.ts`,
`src/audit/file-audit.ts`, `src/policy/explain.ts`, `src/cli.ts`,
`src/wiring.ts`, `src/e2e.uploads.test.ts`, existing tests touched by the
`Bounds` and audit changes, `README.md`, `examples/`.

Negative scope: no edit of binary files, no resizing or conversion, no
change to read, list, search, move or delete semantics, the resolver, or
`rules.ts`; no change to `DEFAULT_TYPES`; no `diff` support for upload
types; no new dependency; nothing under `docs/current/`.

## Plan

Allowlist, never list and signature table in `src/upload/types.ts`;
`checkUpload` dispatches to a strict bounded ZIP reader (no ZIP64,
encryption, overlap or duplicate names; at most 10,000 entries of 1,024-byte
names), the OOXML/ODF part check, a PDF name scan over raw bytes and
node:zlib-inflated streams (total cap four times `uploadBytes`), and an svg
prolog scan. The write view decodes strict base64 after the path and access
checks, measures size before and after decoding, judges content facts as a
non-Markdown file, then runs the content check before the writer. No XML
parser among the dependencies, so the svg root is a tested scan.

Verification: `src/upload/upload.test.ts` (all platforms),
`src/e2e.uploads.test.ts` (Linux, through the MCP server), config, explain
and server tests; `make verify`; the Linux suite through the t14 helper.

Risks: PDF and Office checks are heuristics; remote template references in
Office files and exploits of viewer flaws are not caught (README says so).

## Run log

- Scope grew twice during implementation on owner decisions relayed by
  the coordinator: the safe-type allowlist with deep checks, then svg,
  html and css allowed as never-rendered data with a nosniff guard and the
  `.obsidian/` check.

## Independent review

Pending

## Outcome

Pending
