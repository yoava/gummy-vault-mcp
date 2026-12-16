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
import { Grants, type PathScope } from "./grants.js";

export const FORBIDDEN = "forbidden";
export const INTERNAL_ERROR = "internal error";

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
  const { audit } = options;

  async function run<T>(
    caller: Identity,
    tool: ToolName,
    handle: (scope: PathScope) => Promise<Handled<T>>,
  ): Promise<ToolResult<T>> {
    const decision = grants.decide(caller, tool);
    let handled: Handled<T>;
    if (!decision.allowed) {
      handled = { ok: false, outcome: "forbidden", message: FORBIDDEN, trail: { reason: decision.reason } };
    } else {
      try {
        handled = await handle(decision.scope);
      } catch {
        handled = { ok: false, outcome: "error", message: INTERNAL_ERROR, trail: { reason: "error" } };
      }
    }
    const result: ToolResult<T> = handled.ok
      ? { ok: true, value: handled.value, bytes: serializedBytes(handled.value) }
      : { ok: false, outcome: handled.outcome, message: handled.message };
    try {
      await audit.append(
        record(now(), caller, tool, handled.trail, result, (rel) => audit.hashPath(rel)),
      );
    } catch {
      return { ok: false, outcome: "error", message: INTERNAL_ERROR };
    }
    return result;
  }

  return {
    list: (caller, args) => run(caller, "list", (scope) => view.list(scope, args)),
    search: (caller, args) => run(caller, "search", (scope) => view.search(scope, args)),
    read: (caller, args) => run(caller, "read", (scope) => view.read(scope, args)),
  };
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
