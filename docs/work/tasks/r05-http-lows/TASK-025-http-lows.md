---
status: active
release: r05-http-lows
number: 025
size: M
prd: PRD-001.R19, PRD-001.R52
---

# TASK-025 — Audit unknown calls and tighten the request body read

## Spec

Findings of an other-family security review of the 0.4.0 HTTP entry.

- AC-1: An authenticated `tools/call` naming no registered tool (including a
  write tool with writes off), a body that is not JSON and a JSON-RPC batch
  are audited with a fixed reason and without the name sent; the error is
  still sent when the append fails (R19).
- AC-2: `100 Continue` is sent only after the declared `Content-Length`
  passed the limit.
- AC-3: the body read settles when the request closes before its end and
  drops what it buffered; after a 413 the socket is destroyed, not drained.
- AC-4: every other refusal after sign-in is audited once with a fixed
  reason and no caller text: 413, 404, 405, the SDK's 406, 415 and invalid
  message, and a `tools/call` of a real tool with non-object `arguments`
  or sent as a notification (R19). A request pipelined behind a refusal
  that closes the connection does not run.

## Scope

`src/http/handler.ts`, `src/mcp/tools.ts`, `src/contracts.ts`, one export in
`src/view/tools.ts`, `src/http/handler.test.ts`, CHANGELOG, README, the plan
item for `100 Continue`. Not: configuration, dependencies, refusals before
sign-in.

## Plan

- Records use a new `event` value, `request`; reasons and outcomes are the
  `REFUSALS` table in `src/http/handler.ts`.
- SDK refusals are read at one boundary, what the transport sends back (HTTP
  status 400 or above, or a JSON-RPC error), not re-validated case by case.
  They are appended after the response is sent: it holds no result (R19).
- The HTTP entry tests the parsed message against the registered tool names
  (`isUnknownToolCall`); a test ties it to `tools/list` in both modes.
- A `tools/call` with no name or a non-string name is `unknown-tool`.
- A body cut short is audited as `bad-request`.
- `stream.finished` ends the read, also for a request already destroyed.
- Node 26 already destroys the socket after a `Connection: close` response;
  a test proves it and no code was added.

- `event: "request"` is additive: no earlier value or field changes. It
  awaits the owner's yes.

## Run log

- A client still writing when the server destroys the socket may get `EPIPE`
  before it reads the 413 (Node's close, unchanged).

## Independent review

Claude-only (Fable), three rounds: a notification-form call left no
record, and a request pipelined behind a `Connection: close` refusal still
ran its tool; both fixed; approved with nits. No other-family review:
Gemini's quota and Codex's spend cap were reached.

## Outcome

Pending
