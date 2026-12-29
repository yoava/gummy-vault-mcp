import { once } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { finished } from "node:stream";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Audit, AuditRecord, Identity, Tools } from "../contracts.js";
import type { Authenticate } from "../auth/access.js";
import { createMcpServer, isUnknownToolCall } from "../mcp/tools.js";
import { identityLabel } from "../view/tools.js";
import { type InFlight, trackTools } from "./in-flight.js";

export interface HandlerOptions {
  readonly origins: readonly string[];
  /** Exact URL paths that serve MCP (`http.paths`); any other path gets 404. */
  readonly paths: readonly string[];
  readonly requestBytes: number;
  readonly authenticate: Authenticate;
  /** False for a caller no allow rule names, who is refused with 403 (R30); `access.known`. */
  readonly granted: (caller: Identity) => boolean;
  readonly audit: Audit;
  readonly tools: Tools;
  /** Holds every request's admission, tool call and refusal record, so a stop can wait for them. */
  readonly inFlight: InFlight;
  /** Operational errors only; never request content or credentials. */
  readonly log: (line: string) => void;
}

/** The fixed reasons for refusing a signed-in caller's request, with the outcome each records. */
const REFUSALS = {
  "unknown-path": "unavailable",
  "bad-method": "invalid",
  "over-limit": "limit",
  "bad-request": "invalid",
  "unknown-tool": "invalid",
} as const;
type RefusalReason = keyof typeof REFUSALS;

type Handler = (req: IncomingMessage, res: ServerResponse) => void;

/**
 * Origin check, authentication, then stateless MCP over POST (R22, R25).
 * Every response is JSON, never raw vault bytes; nosniff keeps a browser
 * from treating it as anything else.
 */
export function createHandler(options: HandlerOptions): Handler {
  return (req, res) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    handle(options, req, res).catch((error: unknown) => {
      options.log(`request failed: ${error instanceof Error ? error.name : "unknown"}`);
      if (!res.headersSent) sendJson(res, 500, { error: "internal" });
      else res.destroy();
    });
  };
}

async function handle(
  options: HandlerOptions,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  // Nothing runs behind an answer that says `Connection: close`. A pipelined
  // request either waits for its turn, which then never comes, or is parsed
  // once Node has ended the socket.
  if (res.socket === null) await once(res, "socket");
  if (req.socket.writableEnded) return;

  const admitted = await options.inFlight.run(() => admit(options, req, res));
  if (admitted === undefined) return;
  const sdkRefused = await serveMcp(options, admitted.caller, req, res, admitted.message);
  if (sdkRefused && !admitted.recorded) await admitted.refused("bad-request");
}

/** A request past every check before the MCP layer. */
interface Admitted {
  readonly caller: Identity;
  readonly message: unknown;
  /** True when the refusal the MCP layer will send is already recorded. */
  readonly recorded: boolean;
  readonly refused: (reason: RefusalReason) => Promise<void>;
}

/** Runs the checks in order; undefined once a refusal is recorded and answered. */
async function admit(options: HandlerOptions, req: IncomingMessage, res: ServerResponse): Promise<Admitted | undefined> {
  const origin = req.headersDistinct.origin;
  if (origin !== undefined && (origin.length !== 1 || !options.origins.includes(origin[0] ?? ""))) {
    await auditRefusal(options, { event: "auth", outcome: "forbidden", reason: "bad-origin" });
    sendJson(res, 403, { error: "forbidden" }, true);
    return undefined;
  }

  const auth = await options.authenticate(req.headersDistinct);
  if (!auth.ok) {
    await auditRefusal(options, { event: "auth", outcome: "unauthenticated", reason: auth.reason });
    sendJson(res, 401, { error: "unauthorized" }, true);
    return undefined;
  }
  if (!options.granted(auth.identity)) {
    await auditRefusal(options, { event: "auth", identity: identityLabel(auth.identity), outcome: "forbidden", reason: "no-grant" });
    sendJson(res, 403, { error: "forbidden" }, true);
    return undefined;
  }

  const refused = (reason: RefusalReason): Promise<void> =>
    auditRefusal(options, {
      event: "request",
      identity: identityLabel(auth.identity),
      outcome: REFUSALS[reason],
      reason,
    });

  // Match the raw request target, as the proxy routed it: a parsed URL would
  // resolve dot segments, backslashes and absolute forms onto a configured path.
  // A fragment is never part of a request target; refuse any `#` rather than guess.
  const target = req.url ?? "";
  const path = target.split("?", 1)[0] ?? "";
  if (target.includes("#") || !options.paths.includes(path)) {
    await refused("unknown-path");
    sendJson(res, 404, { error: "not found" }, true);
    return undefined;
  }
  if (req.method !== "POST") {
    await refused("bad-method");
    res.setHeader("Allow", "POST");
    sendJson(res, 405, { error: "method not allowed" }, true);
    return undefined;
  }

  // A declared length over the limit is refused before the client is asked to send the body (R52).
  if (Number(req.headers["content-length"]) > options.requestBytes) {
    await refused("over-limit");
    sendJson(res, 413, { error: "request too large" }, true);
    return undefined;
  }
  if (req.headers.expect?.toLowerCase() === "100-continue") res.writeContinue();
  const body = await readBody(req, options.requestBytes);
  if (body === "too-large") {
    await refused("over-limit");
    // `Connection: close` makes Node destroy the socket once this is flushed.
    sendJson(res, 413, { error: "request too large" }, true);
    return undefined;
  }
  if (body === "aborted") {
    await refused("bad-request");
    res.destroy();
    return undefined;
  }
  let parsed: unknown;
  try {
    // Strict, so bytes that are not UTF-8 are refused, not stored as U+FFFD; a BOM still fails the parse.
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(body));
  } catch {
    await refused("bad-request");
    sendJson(res, 400, {
      jsonrpc: "2.0",
      error: { code: -32700, message: "Parse error" },
      id: null,
    });
    return undefined;
  }
  if (Array.isArray(parsed)) {
    await refused("bad-request");
    // MCP 2025-06-18 and later carry one JSON-RPC message per POST.
    sendJson(res, 400, {
      jsonrpc: "2.0",
      error: { code: -32600, message: "Invalid Request" },
      id: null,
    });
    return undefined;
  }
  // The name sent is never recorded: it is the caller's text, of any size.
  // A `tools/call` without an id is a notification: the SDK drops it unanswered.
  const message = parsed as { method?: unknown; id?: unknown } | null;
  const reason = isUnknownToolCall(parsed, options.tools.writes !== undefined)
    ? "unknown-tool"
    : message?.method === "tools/call" && message.id === undefined
      ? "bad-request"
      : undefined;
  if (reason !== undefined) await refused(reason);
  return { caller: auth.identity, message: parsed, recorded: reason !== undefined, refused };
}

async function serveMcp(
  options: HandlerOptions,
  caller: Identity,
  req: IncomingMessage,
  res: ServerResponse,
  body: unknown,
): Promise<boolean> {
  const server = createMcpServer(trackTools(options.tools, options.inFlight), caller, options.log);
  // No sessionIdGenerator: stateless, no session ids issued or accepted.
  const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true });
  res.setHeader("Cache-Control", "no-store");
  res.on("close", () => {
    void transport.close();
    void server.close();
  });
  // What the SDK refuses on its own leaves as an HTTP error status, or as a
  // JSON-RPC error under 200; both are read here, so no case is repeated (R19).
  const sent = { error: false };
  const send = transport.send.bind(transport);
  transport.send = (message, sendOptions) => {
    sent.error ||= "error" in message;
    return send(message, sendOptions);
  };
  await server.connect(transport);
  await transport.handleRequest(req, res, body);
  return sent.error || res.statusCode >= 400;
}

async function auditRefusal(
  options: HandlerOptions,
  refusal: Pick<AuditRecord, "event" | "identity" | "outcome" | "reason">,
): Promise<void> {
  try {
    await options.inFlight.run(() => options.audit.append({ time: new Date().toISOString(), bytes: 0, ...refusal }));
  } catch {
    // The refusal carries no result, so it is still sent (R19); the failure is surfaced to the operator.
    options.log("audit append failed for a refused request");
  }
}

/**
 * Reads at most `limit` bytes; anything longer is refused before parsing.
 * "aborted" when the request ends early, also before this was called.
 */
function readBody(req: IncomingMessage, limit: number): Promise<Buffer | "too-large" | "aborted"> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const settle = (body: Buffer | "too-large" | "aborted"): void => {
      req.off("data", keep);
      chunks.length = 0;
      resolve(body);
    };
    const keep = (chunk: Buffer): void => {
      size += chunk.length;
      if (size > limit) {
        // Read no more while the refusal is recorded and sent.
        req.pause();
        settle("too-large");
      }
      else chunks.push(chunk);
    };
    req.on("data", keep);
    finished(req, (error) => {
      settle(error ? "aborted" : Buffer.concat(chunks));
    });
  });
}

function sendJson(res: ServerResponse, status: number, body: object, close = false): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(text),
    "Cache-Control": "no-store",
    ...(close ? { Connection: "close" } : {}),
  });
  res.end(text);
}
