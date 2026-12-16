import { createHmac, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { parse } from "yaml";
import type { Audit, AuditRecord, Config, RuleType, Tools } from "./contracts.js";
import { createAccessAuthenticator, type Authenticate } from "./auth/access.js";
import { createHandler } from "./http/handler.js";
import { listen, listenTarget } from "./http/listen.js";
import { stubTools } from "./mcp/stub-tools.js";

export interface DryRunReport {
  readonly servable: readonly string[];
  readonly denied: Readonly<Partial<Record<RuleType, number>>>;
}

/** Components the edge consumes; the integrator replaces each stub with its slice. */
export interface Wiring {
  loadConfig(file: string): Promise<Config>;
  audit(config: Config): Promise<Audit>;
  tools(config: Config, audit: Audit): Promise<Tools>;
  dryRun(config: Config): Promise<DryRunReport>;
}

export interface RunningServer {
  readonly address: string;
  close(): Promise<void>;
}

export interface ServeOptions {
  readonly audit: Audit;
  readonly tools: Tools;
  /** Defaults to Cloudflare Access validation of the configured team and audience. */
  readonly authenticate?: Authenticate;
  readonly log: (line: string) => void;
}

/** Starts HTTP mode (R22): validates the listen address, then serves until closed. */
export async function startServer(config: Config, options: ServeOptions): Promise<RunningServer> {
  const target = listenTarget(config);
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
  const authenticate =
    options.authenticate ??
    createAccessAuthenticator({
      teamDomain: config.cloudflare.teamDomain,
      audience: config.cloudflare.audience,
    });
  const handler = createHandler({
    origins,
    requestBytes,
    authenticate,
    audit: options.audit,
    tools: options.tools,
    log: options.log,
  });
  // Node truncates the header list past maxHeadersCount, which could hide a second
  // assertion or an Origin; lift the count and rely on the byte cap instead.
  const server = createServer({ maxHeaderSize: 16 * 1024 }, handler);
  server.maxHeadersCount = 0;
  // Send 100 Continue only after the Origin, authentication and size checks.
  server.on("checkContinue", handler);
  server.headersTimeout = 10_000;
  server.requestTimeout = Math.max(timeMs * 2, 10_000);
  await listen(server, target);
  const address = target.kind === "socket" ? target.path : `${target.host}:${String(target.port)}`;
  return {
    address,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) reject(error);
          else resolve();
        });
        server.closeAllConnections();
      }),
  };
}

const DEFAULT_BOUNDS = {
  requestBytes: 1024 * 1024,
  fileBytes: 8 * 1024 * 1024,
  responseBytes: 4 * 1024 * 1024,
  searchFiles: 50_000,
  searchBytes: 512 * 1024 * 1024,
  listEntries: 5000,
  timeMs: 15_000,
};

/**
 * Stub until the vault slice's loader lands: reads the YAML file and fills
 * defaults, checking only the fields HTTP mode needs.
 */
export async function loadConfigStub(file: string): Promise<Config> {
  const raw: unknown = parse(await readFile(file, "utf8"));
  if (typeof raw !== "object" || raw === null) throw new Error("config: not a mapping");
  const doc = raw as Partial<Config> & {
    http?: Partial<Config["http"]>;
    bounds?: Partial<Config["bounds"]>;
  };
  const cloudflare = doc.cloudflare;
  if (
    typeof cloudflare?.teamDomain !== "string" ||
    typeof cloudflare.audience !== "string"
  ) {
    throw new Error("config: cloudflare.teamDomain and cloudflare.audience are required");
  }
  const http: Partial<Config["http"]> = doc.http ?? {};
  return {
    root: doc.root ?? "",
    include: doc.include ?? [],
    exclude: doc.exclude ?? [],
    types: doc.types ?? {},
    frontmatter: doc.frontmatter ?? [],
    tags: doc.tags ?? [],
    bounds: { ...DEFAULT_BOUNDS, ...doc.bounds },
    audit: doc.audit ?? { file: "", keyFile: "" },
    http: {
      ...(http.socket === undefined ? {} : { socket: http.socket }),
      ...(http.host === undefined ? {} : { host: http.host }),
      ...(http.port === undefined ? {} : { port: http.port }),
      socketMode: http.socketMode ?? 0o660,
      allowNonLoopback: http.allowNonLoopback ?? false,
      origins: http.origins ?? [],
    },
    cloudflare: { teamDomain: cloudflare.teamDomain, audience: cloudflare.audience },
    grants: doc.grants ?? [],
  };
}

/** Stub until the audit slice lands: JSON lines on stderr, HMAC with a per-process key. */
export function stderrAudit(write: (line: string) => void): Audit {
  const key = randomBytes(32);
  return {
    append: (record: AuditRecord) => {
      write(JSON.stringify(record));
      return Promise.resolve();
    },
    hashPath: (rel) => createHmac("sha256", key).update(rel).digest("hex"),
  };
}

export const stubWiring: Wiring = {
  loadConfig: loadConfigStub,
  audit: () => Promise.resolve(stderrAudit((line) => process.stderr.write(`${line}\n`))),
  tools: () => Promise.resolve(stubTools),
  dryRun: () => Promise.reject(new Error("dry-run is not available in this build")),
};
