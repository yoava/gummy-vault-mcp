import type {
  AccessRules,
  Audit,
  AuditRecord,
  Bounds,
  Identity,
  ToolName,
  ToolResult,
  Tools,
  Vault,
  WriteTools,
} from "../contracts.js";
import type { Writer } from "../write/writer.js";
import { FileAccess, type FactsSource } from "./access.js";
import { CallerView, INVALID, serializedBytes, type Handled, type Trail } from "./caller-view.js";
import { LimitError } from "./deadline.js";
import { parseFolder } from "./path.js";
import { WriteView, type CryptGuard } from "./write-view.js";

export const FORBIDDEN = "forbidden";
export const INTERNAL_ERROR = "internal error";
export const SEARCH_LIMIT = "search limit reached; narrow the path";
export const TIME_LIMIT = "time limit reached";
export const RESPONSE_LIMIT = "response limit reached";
export const WRITES_STOPPED = "writes are stopped: the audit log failed";
export const SERVER_STOPPING = "writes are stopped: the server is stopping";

export const WRITE_TOOLS: ReadonlySet<ToolName> = new Set(["create", "edit", "move", "delete"]);

export interface ToolsOptions {
  readonly vault: Vault;
  readonly audit: Audit;
  /** Compiled access rules (ADR-003). */
  readonly access: AccessRules;
  /** Content facts and git-crypt coverage; required when a rule reads content. */
  readonly facts?: FactsSource;
  readonly bounds: Bounds;
  /** See CallerViewOptions.searchable. */
  readonly searchable?: (rel: string) => boolean;
  /** Clock for audit timestamps. */
  readonly now?: () => Date;
  /** Enables the write tools (R33): the writer, the git-crypt guard of written paths, the text types create and edit may write, and the extensions create may write from bytes. */
  readonly writes?: {
    readonly writer: Writer;
    readonly crypt: CryptGuard;
    readonly textPath: (rel: string) => boolean;
    readonly mediaType: (rel: string) => string | undefined;
    readonly uploads?: ReadonlySet<string>;
  };
}

/** Audit identity: issuer and subject, joined by "#". */
export function identityLabel(caller: Identity): string {
  return `${caller.issuer}#${caller.subject}`;
}

/**
 * The tools the MCP layer calls (R12, R19, R30): refuse a caller no allow
 * names, or a tool no allow grants it, as forbidden; run the views, which
 * decide per file through the access rules; and append exactly one audit
 * record per call. When
 * the record cannot be written, the call returns no result, except a write
 * that already committed: it reports the write with the audit failure
 * flagged (ADR-002).
 */
export function createTools(options: ToolsOptions): Tools {
  const access = new FileAccess({
    rules: options.access,
    ...(options.facts === undefined ? {} : { source: options.facts }),
    maxContentBytes: options.bounds.fileBytes,
  });
  const view = new CallerView({
    vault: options.vault,
    bounds: options.bounds,
    access,
    ...(options.searchable === undefined ? {} : { searchable: options.searchable }),
  });
  const now = options.now ?? (() => new Date());
  const { audit, bounds } = options;
  let stopping = false;

  async function run<T>(
    caller: Identity,
    tool: ToolName,
    args: PathArgs,
    handle: (signal: AbortSignal) => Promise<Handled<T>>,
  ): Promise<ToolResult<T>> {
    // No change is made once its record could not be kept (ADR-002): the log failed, or closes with the server.
    const stopped = WRITE_TOOLS.has(tool) && (audit.failed || stopping);
    let handled: Handled<T>;
    if (stopped) {
      handled = audit.failed
        ? { ok: false, outcome: "error", message: WRITES_STOPPED, trail: { reason: "audit-failed" } }
        : { ok: false, outcome: "error", message: SERVER_STOPPING, trail: { reason: "stopping" } };
    } else if (!options.access.known(caller)) {
      handled = forbidden("no-grant");
    } else if (!options.access.grantsAction(caller, tool)) {
      handled = forbidden("tool-not-granted");
    } else {
      try {
        handled = await handle(AbortSignal.timeout(bounds.timeMs));
      } catch (error) {
        handled = failure(error, args);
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
    const writeView = new WriteView({ vault: options.vault, bounds, access, ...options.writes });
    // A write and its audit record finish before the next write starts, so none commits after a failed record.
    let queue: Promise<unknown> = Promise.resolve();
    const serial = <T>(write: () => Promise<T>): Promise<T> => {
      const result = queue.then(write);
      queue = result.catch(() => undefined);
      return result;
    };
    writes = {
      create: (caller, args) => serial(() => run(caller, "create", args, () => writeView.create(caller, args))),
      edit: (caller, args) => serial(() => run(caller, "edit", args, () => writeView.edit(caller, args))),
      move: (caller, args) => serial(() => run(caller, "move", args, (signal) => writeView.move(caller, args, signal))),
      delete: (caller, args) => serial(() => run(caller, "delete", args, (signal) => writeView.delete(caller, args, signal))),
      stop: () => {
        stopping = true;
      },
    };
  }

  return {
    list: (caller, args) => run(caller, "list", args, (signal) => view.list(caller, args, signal)),
    search: (caller, args) => run(caller, "search", args, (signal) => view.search(caller, args, signal)),
    read: (caller, args) => run(caller, "read", args, (signal) => view.read(caller, args, signal)),
    ...(writes === undefined ? {} : { writes }),
    invalid: (caller, tool) =>
      audit.append(
        record(now(), caller, tool, { reason: "invalid-arguments" }, { ok: false, outcome: "invalid", message: INVALID }, (rel) =>
          audit.hashPath(rel),
        ),
      ),
  };
}

/** A refusal before any file is touched: no allow names the caller, or none grants it this tool (R30). */
function forbidden<T>(reason: "no-grant" | "tool-not-granted"): Handled<T> {
  return { ok: false, outcome: "forbidden", message: FORBIDDEN, trail: { rules: [], reason } };
}

/** The path arguments a tool call names, whichever tool it is. */
interface PathArgs {
  readonly path?: unknown;
  readonly to?: unknown;
}

/** The answer to a call that threw, audited with the hash of each path it names that parses (TASK-026). */
function failure<T>(error: unknown, args: PathArgs): Handled<T> {
  const named = (input: unknown): string | undefined => {
    const rel = parseFolder(input);
    return rel === "" ? undefined : rel;
  };
  const hidden = named(args.path);
  const toHidden = named(args.to);
  const paths = { ...(hidden === undefined ? {} : { hidden }), ...(toHidden === undefined ? {} : { toHidden }) };
  if (error instanceof LimitError) {
    return error.kind === "search"
      ? { ok: false, outcome: "limit", message: SEARCH_LIMIT, trail: { ...paths, reason: "search-limit" } }
      : { ok: false, outcome: "limit", message: TIME_LIMIT, trail: { ...paths, reason: "time-limit" } };
  }
  return { ok: false, outcome: "error", message: INTERNAL_ERROR, trail: { ...paths, reason: "error" } };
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
    ...(trail.rules === undefined ? {} : { rules: trail.rules }),
    bytes: result.ok ? (trail.bytes ?? result.bytes) : 0,
    ...(result.ok && trail.mediaType !== undefined ? { mediaType: trail.mediaType } : {}),
    outcome: result.ok ? "ok" : result.outcome,
    reason: trail.reason,
  };
}
