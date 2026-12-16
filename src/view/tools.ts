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
  WriteTools,
} from "../contracts.js";
import type { Writer } from "../write/writer.js";
import { CallerView, INVALID, type Handled, type Trail } from "./caller-view.js";
import { LimitError } from "./deadline.js";
import { Grants, type PathScope } from "./grants.js";
import { WriteView } from "./write-view.js";

export const FORBIDDEN = "forbidden";
export const INTERNAL_ERROR = "internal error";
export const SEARCH_LIMIT = "search limit reached; narrow the path";
export const TIME_LIMIT = "time limit reached";
export const RESPONSE_LIMIT = "response limit reached";
export const WRITES_STOPPED = "writes are stopped: the audit log failed";

const WRITE_TOOLS: ReadonlySet<ToolName> = new Set(["create", "edit", "move", "delete"]);

export interface ToolsOptions {
  readonly vault: Vault;
  readonly audit: Audit;
  readonly grants: readonly Grant[];
  readonly bounds: Bounds;
  /** See CallerViewOptions.searchable. */
  readonly searchable?: (rel: string) => boolean;
  /** Clock for audit timestamps. */
  readonly now?: () => Date;
  /** Enables the write tools (R33): the writer, and the text types create and edit may write. */
  readonly writes?: {
    readonly writer: Writer;
    readonly textPath: (rel: string) => boolean;
    readonly mediaType: (rel: string) => string | undefined;
  };
}

/** Audit identity: issuer and subject, joined by "#". */
export function identityLabel(caller: Identity): string {
  return `${caller.issuer}#${caller.subject}`;
}

/**
 * The tools the MCP layer calls (R12, R19, R30): authorize per identity,
 * run the caller view, and append exactly one audit record per call. When
 * the record cannot be written, the call returns no result, except a write
 * that already committed: it reports the write with the audit failure
 * flagged (ADR-002).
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
    // No change is made once its record could not be kept (ADR-002).
    const stopped = WRITE_TOOLS.has(tool) && audit.failed;
    let handled: Handled<T>;
    if (stopped) {
      handled = { ok: false, outcome: "error", message: WRITES_STOPPED, trail: { reason: "audit-failed" } };
    } else if (!decision.allowed) {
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
      // A committed write is reported whatever its size; its value is a few paths.
      if (bytes > bounds.responseBytes && !WRITE_TOOLS.has(tool)) {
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
      if (result.ok && WRITE_TOOLS.has(tool)) return { ...result, auditFailed: true };
      if (stopped) return result;
      return { ok: false, outcome: "error", message: INTERNAL_ERROR };
    }
    return result;
  }

  let writes: WriteTools | undefined;
  if (options.writes !== undefined) {
    const writeView = new WriteView({ vault: options.vault, bounds, ...options.writes });
    // A write and its audit record finish before the next write starts, so none commits after a failed record.
    let queue: Promise<unknown> = Promise.resolve();
    const serial = <T>(write: () => Promise<T>): Promise<T> => {
      const result = queue.then(write);
      queue = result.catch(() => undefined);
      return result;
    };
    writes = {
      create: (caller, args) => serial(() => run(caller, "create", (scope) => writeView.create(scope, args))),
      edit: (caller, args) => serial(() => run(caller, "edit", (scope) => writeView.edit(scope, args))),
      move: (caller, args) => serial(() => run(caller, "move", (scope, signal) => writeView.move(scope, args, signal))),
      delete: (caller, args) =>
        serial(() => run(caller, "delete", (scope, signal) => writeView.delete(scope, args, signal))),
    };
  }

  return {
    list: (caller, args) => run(caller, "list", (scope, signal) => view.list(scope, args, signal)),
    search: (caller, args) =>
      run(caller, "search", (scope, signal) => view.search(scope, args, signal)),
    read: (caller, args) => run(caller, "read", (scope, signal) => view.read(scope, args, signal)),
    ...(writes === undefined ? {} : { writes }),
    invalid: (caller, tool) =>
      audit.append(
        record(now(), caller, tool, { reason: "invalid-arguments" }, { ok: false, outcome: "invalid", message: INVALID }, (rel) =>
          audit.hashPath(rel),
        ),
      ),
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
    ...(trail.to === undefined ? {} : { to: trail.to }),
    ...(trail.toHidden === undefined ? {} : { toHash: hashPath(trail.toHidden) }),
    ...(trail.rule === undefined ? {} : { rule: trail.rule }),
    bytes: result.ok ? (trail.bytes ?? result.bytes) : 0,
    outcome: result.ok ? "ok" : result.outcome,
    reason: trail.reason,
  };
}
