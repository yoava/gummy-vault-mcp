import type {
  Audit,
  AuditRecord,
  Bounds,
  Grant,
  Identity,
  ToolName,
  ToolResult,
  Tools,
  Vault,
} from "../contracts.js";
import { CallerView, type Handled, type Trail } from "./caller-view.js";
import { LimitError } from "./deadline.js";
import { Grants, type PathScope } from "./grants.js";

export const FORBIDDEN = "forbidden";
export const INTERNAL_ERROR = "internal error";
export const SEARCH_LIMIT = "search limit reached; narrow the path";
export const TIME_LIMIT = "time limit reached";
export const RESPONSE_LIMIT = "response limit reached";

export interface ToolsOptions {
  readonly vault: Vault;
  readonly audit: Audit;
  readonly grants: readonly Grant[];
  readonly bounds: Bounds;
  /** See CallerViewOptions.searchable. */
  readonly searchable?: (rel: string) => boolean;
  /** Clock for audit timestamps. */
  readonly now?: () => Date;
}

/** Audit identity: issuer and subject, joined by "#". */
export function identityLabel(caller: Identity): string {
  return `${caller.issuer}#${caller.subject}`;
}

/**
 * The tools the MCP layer calls (R12, R19, R30): authorize per identity,
 * run the caller view, and append exactly one audit record per call. When
 * the record cannot be written, the call returns no result.
 */
export function createTools(options: ToolsOptions): Tools {
  const grants = new Grants(options.grants);
  const view = new CallerView({
    vault: options.vault,
    bounds: options.bounds,
    ...(options.searchable === undefined ? {} : { searchable: options.searchable }),
  });
  const now = options.now ?? (() => new Date());
  const { audit, bounds } = options;

  async function run<T>(
    caller: Identity,
    tool: ToolName,
    handle: (scope: PathScope, signal: AbortSignal) => Promise<Handled<T>>,
  ): Promise<ToolResult<T>> {
    const decision = grants.decide(caller, tool);
    let handled: Handled<T>;
    if (!decision.allowed) {
      handled = { ok: false, outcome: "forbidden", message: FORBIDDEN, trail: { reason: decision.reason } };
    } else {
      try {
        handled = await handle(decision.scope, AbortSignal.timeout(bounds.timeMs));
      } catch (error) {
        handled = failure(error);
      }
    }
    let result: ToolResult<T>;
    let trail = handled.trail;
    if (!handled.ok) {
      result = { ok: false, outcome: handled.outcome, message: handled.message };
    } else {
      const bytes = serializedBytes(handled.value);
      if (bytes > bounds.responseBytes) {
        result = { ok: false, outcome: "limit", message: RESPONSE_LIMIT };
        trail = { ...trail, reason: "response-limit" };
      } else {
        result = { ok: true, value: handled.value, bytes };
      }
    }
    try {
      await audit.append(
        record(now(), caller, tool, trail, result, (rel) => audit.hashPath(rel)),
      );
    } catch {
      return { ok: false, outcome: "error", message: INTERNAL_ERROR };
    }
    return result;
  }

  return {
    list: (caller, args) => run(caller, "list", (scope, signal) => view.list(scope, args, signal)),
    search: (caller, args) =>
      run(caller, "search", (scope, signal) => view.search(scope, args, signal)),
    read: (caller, args) => run(caller, "read", (scope, signal) => view.read(scope, args, signal)),
  };
}

function failure<T>(error: unknown): Handled<T> {
  if (error instanceof LimitError) {
    return error.kind === "search"
      ? { ok: false, outcome: "limit", message: SEARCH_LIMIT, trail: { reason: "search-limit" } }
      : { ok: false, outcome: "limit", message: TIME_LIMIT, trail: { reason: "time-limit" } };
  }
  return { ok: false, outcome: "error", message: INTERNAL_ERROR, trail: { reason: "error" } };
}

function serializedBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

function record<T>(
  time: Date,
  caller: Identity,
  tool: ToolName,
  trail: Trail,
  result: ToolResult<T>,
  hashPath: (rel: string) => string,
): AuditRecord {
  return {
    time: time.toISOString(),
    identity: identityLabel(caller),
    event: tool,
    ...(trail.path === undefined ? {} : { path: trail.path }),
    ...(trail.hidden === undefined ? {} : { pathHash: hashPath(trail.hidden) }),
    ...(trail.rule === undefined ? {} : { rule: trail.rule }),
    bytes: result.ok ? result.bytes : 0,
    outcome: result.ok ? "ok" : result.outcome,
    reason: trail.reason,
  };
}
