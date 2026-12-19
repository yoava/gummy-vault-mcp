import type { IncomingMessage, ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Audit, Identity, Tools } from "../contracts.js";
import type { Authenticate } from "../auth/access.js";
import { createMcpServer } from "../mcp/tools.js";
import { identityLabel } from "../view/tools.js";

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
  /** Operational errors only; never request content or credentials. */
  readonly log: (line: string) => void;
}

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
  const origin = req.headersDistinct.origin;
  if (origin !== undefined && (origin.length !== 1 || !options.origins.includes(origin[0] ?? ""))) {
    await auditRefusal(options, "forbidden", "bad-origin");
    sendJson(res, 403, { error: "forbidden" }, true);
    return;
  }

  const auth = await options.authenticate(req.headersDistinct);
  if (!auth.ok) {
    await auditRefusal(options, "unauthenticated", auth.reason);
    sendJson(res, 401, { error: "unauthorized" }, true);
    return;
  }
  if (!options.granted(auth.identity)) {
    await auditRefusal(options, "forbidden", "no-grant", identityLabel(auth.identity));
    sendJson(res, 403, { error: "forbidden" }, true);
    return;
  }

  // Match the raw request target, as the proxy routed it: a parsed URL would
  // resolve dot segments, backslashes and absolute forms onto a configured path.
  // A fragment is never part of a request target; refuse any `#` rather than guess.
  const target = req.url ?? "";
  const path = target.split("?", 1)[0] ?? "";
  if (target.includes("#") || !options.paths.includes(path)) {
    sendJson(res, 404, { error: "not found" }, true);
    return;
  }
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    sendJson(res, 405, { error: "method not allowed" }, true);
    return;
  }

  if (req.headers.expect?.toLowerCase() === "100-continue") res.writeContinue();
  const body = await readBody(req, options.requestBytes);
  if (body === "too-large") {
    sendJson(res, 413, { error: "request too large" }, true);
    return;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(body.toString("utf8"));
  } catch {
    sendJson(res, 400, {
      jsonrpc: "2.0",
      error: { code: -32700, message: "Parse error" },
      id: null,
    });
    return;
  }
  if (Array.isArray(parsed)) {
    // MCP 2025-06-18 and later carry one JSON-RPC message per POST.
    sendJson(res, 400, {
      jsonrpc: "2.0",
      error: { code: -32600, message: "Invalid Request" },
      id: null,
    });
    return;
  }
  await serveMcp(options, auth.identity, req, res, parsed);
}

async function serveMcp(
  options: HandlerOptions,
  caller: Identity,
  req: IncomingMessage,
  res: ServerResponse,
  body: unknown,
): Promise<void> {
  const server = createMcpServer(options.tools, caller, options.log);
  // No sessionIdGenerator: stateless, no session ids issued or accepted.
  const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true });
  res.setHeader("Cache-Control", "no-store");
  res.on("close", () => {
    void transport.close();
    void server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, body);
}

async function auditRefusal(
  options: HandlerOptions,
  outcome: "forbidden" | "unauthenticated",
  reason: string,
  identity?: string,
): Promise<void> {
  try {
    await options.audit.append({
      time: new Date().toISOString(),
      ...(identity === undefined ? {} : { identity }),
      event: "auth",
      bytes: 0,
      outcome,
      reason,
    });
  } catch {
    // The refusal carries no result, so it is still sent (R19); the failure is surfaced to the operator.
    options.log("audit append failed for a refused request");
  }
}

/** Reads at most `limit` bytes; anything longer is refused before parsing. */
function readBody(req: IncomingMessage, limit: number): Promise<Buffer | "too-large"> {
  const declared = Number(req.headers["content-length"]);
  if (Number.isFinite(declared) && declared > limit) {
    req.resume();
    return Promise.resolve("too-large");
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    req.on("data", (chunk: Buffer) => {
      if (done) return;
      size += chunk.length;
      if (size > limit) {
        done = true;
        chunks.length = 0;
        req.resume();
        resolve("too-large");
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!done) {
        done = true;
        resolve(Buffer.concat(chunks));
      }
    });
    req.on("error", (error) => {
      if (!done) {
        done = true;
        reject(error);
      }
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
