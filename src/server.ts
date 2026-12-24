import { createServer } from "node:http";
import type { Audit, Config, Tools } from "./contracts.js";
import type { Authenticate } from "./auth/access.js";
import { createHandler } from "./http/handler.js";
import { InFlight } from "./http/in-flight.js";
import { mcpPathsProblem } from "./config/config.js";
import { listen, listenTarget, SOCKET_GROUP_REQUIRED, SOCKET_MODE_TOO_OPEN, socketGroupRequired, socketModeTooOpen } from "./http/listen.js";

export interface RunningServer {
  readonly address: string;
  /** Drops every connection, then resolves once the calls still running have finished and are recorded. */
  close(): Promise<void>;
}

export interface ServeOptions {
  readonly audit: Audit;
  readonly tools: Tools;
  readonly authenticate: Authenticate;
  readonly log: (line: string) => void;
}

/** Starts HTTP mode (R22): validates the listen address, then serves until closed. */
export async function startServer(config: Config, options: ServeOptions): Promise<RunningServer> {
  const target = listenTarget(config);
  if (socketModeTooOpen(config.http)) throw new Error(SOCKET_MODE_TOO_OPEN);
  if (socketGroupRequired(config.http)) throw new Error(SOCKET_GROUP_REQUIRED);
  const { requestBytes, timeMs } = config.bounds;
  if (!Number.isSafeInteger(requestBytes) || requestBytes <= 0) {
    throw new Error("bounds.requestBytes must be a positive integer");
  }
  if (!Number.isSafeInteger(timeMs) || timeMs <= 0) {
    throw new Error("bounds.timeMs must be a positive integer");
  }
  const { origins } = config.http;
  if (!Array.isArray(origins) || !origins.every((o) => typeof o === "string")) {
    throw new Error("http.origins must be a list of strings");
  }
  const { paths } = config.http;
  const pathsProblem = Array.isArray(paths) ? mcpPathsProblem(Array.from(paths)) : "must be a list of strings";
  if (pathsProblem !== undefined) throw new Error(`http.paths ${pathsProblem}`);
  const inFlight = new InFlight();
  const handler = createHandler({
    origins,
    paths,
    requestBytes,
    authenticate: options.authenticate,
    granted: (caller) => config.access.known(caller),
    audit: options.audit,
    tools: options.tools,
    inFlight,
    log: options.log,
  });
  // Node truncates the header list past maxHeadersCount, which could hide a second
  // assertion or an Origin; lift the count and rely on the byte cap instead.
  const server = createServer({ maxHeaderSize: 16 * 1024 }, handler);
  server.maxHeadersCount = 0;
  // Send 100 Continue only after the Origin, authentication and size checks.
  server.on("checkContinue", handler);
  // Node answers any other Expect value itself, with an unaudited 417.
  server.on("checkExpectation", handler);
  server.headersTimeout = 10_000;
  server.requestTimeout = Math.max(timeMs * 2, 10_000);
  await listen(server, target);
  const address = target.kind === "socket" ? target.path : `${target.host}:${String(target.port)}`;
  return {
    address,
    close: async () => {
      options.tools.writes?.stop();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) reject(error);
          else resolve();
        });
        server.closeAllConnections();
      });
      await inFlight.stop();
    },
  };
}
