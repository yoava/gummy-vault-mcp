import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { Identity, ToolName, ToolResult, Tools, WriteTools, WriteValue } from "../contracts.js";
import { MAX_CURSOR_CHARS } from "../view/cursor.js";
import { WRITE_TOOLS } from "../view/tools.js";
import { packageVersion } from "../version.js";

const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

/** Changes data, never destroys it: create and edit (R17). */
const WRITES = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
} as const;

/** Move and delete (R17): destructive, though delete only moves to the trash. */
const DESTRUCTIVE = { ...WRITES, destructiveHint: true } as const;

const PATH = z.string().max(4096);
const REVISION = z.string().max(64);

/** A fresh MCP server bound to one verified caller; built per request (stateless). */
export function createMcpServer(
  tools: Tools,
  caller: Identity,
  log: (line: string) => void = () => undefined,
): McpServer {
  const server = new McpServer(
    { name: "gummy-vault-mcp", version: packageVersion() },
    { capabilities: { tools: {} } },
  );

  server.registerTool(
    "list",
    {
      title: "List notes",
      description:
        "List the files and folders you may read under a folder (default: the vault root). " +
        "Pass the returned cursor to get the next page.",
      inputSchema: { path: PATH.optional(), cursor: z.string().max(MAX_CURSOR_CHARS).optional() },
      annotations: READ_ONLY,
    },
    guarded(log, "list", async ({ path, cursor }) =>
      asJson(
        await tools.list(caller, {
          ...(path === undefined ? {} : { path }),
          ...(cursor === undefined ? {} : { cursor }),
        }),
      ),
    ),
  );

  server.registerTool(
    "search",
    {
      title: "Search notes",
      description:
        "Case-insensitive literal text search over the notes you may search, optionally under a folder. " +
        "Returns path, line number and the matching line; a note found by its name only has line 0 and an empty snippet.",
      inputSchema: {
        query: z.string().min(1).max(1024),
        path: PATH.optional(),
        limit: z.number().int().min(1).max(1000).optional(),
      },
      annotations: READ_ONLY,
    },
    guarded(log, "search", async ({ query, path, limit }) =>
      asJson(
        await tools.search(caller, {
          query,
          ...(path === undefined ? {} : { path }),
          ...(limit === undefined ? {} : { limit }),
        }),
      ),
    ),
  );

  server.registerTool(
    "read",
    {
      title: "Read a note",
      description: "Read one file by its vault-relative path, as text or base64 bytes.",
      inputSchema: { path: PATH },
      annotations: READ_ONLY,
    },
    guarded(log, "read", async ({ path }: { path: string }): Promise<CallToolResult> => {
      const result = await tools.read(caller, { path });
      if (!result.ok) return failure(result.message);
      const file = result.value;
      // R36: with writes on, every read names the revision an edit must cite.
      const revision: CallToolResult["content"] =
        tools.writes === undefined
          ? []
          : [{ type: "text", text: JSON.stringify({ path: file.path, revision: file.revision }) }];
      if (file.kind === "text") {
        return { content: [{ type: "text", text: file.text }, ...revision] };
      }
      // An svg goes back as text, never as an image block a client would render (R65).
      if (file.mediaType === "image/svg+xml") {
        return { content: [{ type: "text", text: Buffer.from(file.base64, "base64").toString("utf8") }, ...revision] };
      }
      if (file.mediaType.startsWith("image/")) {
        return { content: [{ type: "image", data: file.base64, mimeType: file.mediaType }, ...revision] };
      }
      return {
        content: [
          {
            type: "resource",
            resource: {
              uri: `vault:///${file.path.split("/").map(encodeURIComponent).join("/")}`,
              mimeType: file.mediaType,
              blob: file.base64,
            },
          },
          ...revision,
        ],
      };
    }),
  );

  if (tools.writes !== undefined) registerWrites(server, tools.writes, caller, log);
  auditRejections(server, async (name) => {
    if (!TOOL_NAMES.has(name)) return;
    try {
      await tools.invalid(caller, name as ToolName);
    } catch {
      log(`${name} failed: audit of invalid arguments`);
    }
  });
  return server;
}

const TOOL_NAMES: ReadonlySet<string> = new Set(["list", "search", "read", "create", "edit", "move", "delete"]);

/**
 * True for a `tools/call` message naming no tool a server with these
 * `writes` registers: the SDK refuses it before any handler runs, so the
 * HTTP entry audits it (R19).
 */
export function isUnknownToolCall(message: unknown, writes: boolean): boolean {
  const call = message as { method?: unknown; params?: { name?: unknown } | null } | null;
  if (call?.method !== "tools/call") return false;
  const name = call.params?.name;
  if (typeof name !== "string" || !TOOL_NAMES.has(name)) return true;
  return !writes && WRITE_TOOLS.has(name as ToolName);
}

/**
 * The SDK checks arguments against each tool's schema and answers a
 * mismatch itself, before any handler runs; this wraps that check so the
 * refusal is audited too (R19). The SDK version is pinned; if the check is
 * ever renamed, construction fails instead of silently skipping the audit.
 */
function auditRejections(server: McpServer, rejected: (tool: string) => Promise<void>): void {
  const sdk = server as unknown as {
    validateToolInput?: (tool: unknown, args: unknown, name: string) => Promise<unknown>;
  };
  const validate = sdk.validateToolInput;
  if (typeof validate !== "function") throw new Error("MCP SDK has no tool input check to audit");
  sdk.validateToolInput = async (tool, args, name) => {
    try {
      return await validate.call(server, tool, args, name);
    } catch (error) {
      await rejected(name);
      throw error;
    }
  };
}

/** The write tools (R33): registered only when writes are enabled. */
function registerWrites(server: McpServer, writes: WriteTools, caller: Identity, log: (line: string) => void): void {
  server.registerTool(
    "create",
    {
      title: "Create a note or attachment",
      description:
        "Create a new file at a vault-relative path; missing folders are made. Give exactly one of: " +
        "content (the text of a text file, such as a .md note) or bytes (standard base64 of an attachment, " +
        "such as an image, PDF or Office document, which a note can then embed with ![[name.png]]). " +
        "Uploads are limited to safe types and checked: a file whose content does not match its extension, " +
        "or that carries macros, scripts or embedded files, is refused with the reason. " +
        "Refuses if anything already exists there. Returns the file's revision.",
      inputSchema: { path: PATH, content: z.string().optional(), bytes: z.string().optional() },
      annotations: WRITES,
    },
    guarded(log, "create", async ({ path, content, bytes }) =>
      asWrite(
        await writes.create(caller, {
          path,
          ...(content === undefined ? {} : { content }),
          ...(bytes === undefined ? {} : { bytes }),
        }),
      ),
    ),
  );

  server.registerTool(
    "edit",
    {
      title: "Edit a note",
      description:
        "Change a text file you read, citing the revision read returned. Give exactly one of: " +
        "content (replace the whole file), old and new (replace the one exact occurrence of old), " +
        "or append (add the text to the end exactly as given; start it with a newline to begin a new line). " +
        "Refuses if the file changed since that revision. Returns the new revision.",
      inputSchema: {
        path: PATH,
        revision: REVISION,
        content: z.string().optional(),
        old: z.string().optional(),
        new: z.string().optional(),
        append: z.string().optional(),
      },
      annotations: WRITES,
    },
    guarded(log, "edit", async (args) =>
      asWrite(
        await writes.edit(caller, {
          path: args.path,
          revision: args.revision,
          ...(args.content === undefined ? {} : { content: args.content }),
          ...(args.old === undefined ? {} : { old: args.old }),
          ...(args.new === undefined ? {} : { new: args.new }),
          ...(args.append === undefined ? {} : { append: args.append }),
        }),
      ),
    ),
  );

  server.registerTool(
    "move",
    {
      title: "Move or rename",
      description:
        "Move or rename a file or folder to a vault-relative path where nothing exists; missing folders are made. " +
        "Never overwrites.",
      inputSchema: { path: PATH, to: PATH },
      annotations: DESTRUCTIVE,
    },
    guarded(log, "move", async ({ path, to }) => asWrite(await writes.move(caller, { path, to }))),
  );

  server.registerTool(
    "delete",
    {
      title: "Delete to trash",
      description:
        "Move a file or folder into the vault's .trash folder, keeping its path there. Content is never removed. " +
        "Returns where it went.",
      inputSchema: { path: PATH },
      annotations: DESTRUCTIVE,
    },
    guarded(log, "delete", async ({ path }) => asWrite(await writes.delete(caller, { path }))),
  );
}

/** A write's value; a committed write whose audit failed says so. */
function asWrite(result: ToolResult<WriteValue>): CallToolResult {
  if (!result.ok || result.auditFailed !== true) return asJson(result);
  return { content: [{ type: "text", text: JSON.stringify({ ...result.value, auditFailed: true }) }] };
}

/**
 * A thrown error (an audit append failure, a bug) becomes one fixed message:
 * the SDK would otherwise send the error's own text, which may name host paths.
 */
function guarded<A>(
  log: (line: string) => void,
  tool: string,
  handler: (args: A) => Promise<CallToolResult>,
): (args: A) => Promise<CallToolResult> {
  return async (args) => {
    try {
      return await handler(args);
    } catch (error) {
      log(`${tool} failed: ${error instanceof Error ? error.name : "unknown"}`);
      return failure("internal error");
    }
  };
}

function asJson(result: ToolResult<object>): CallToolResult {
  if (!result.ok) return failure(result.message);
  return { content: [{ type: "text", text: JSON.stringify(result.value) }] };
}

function failure(message: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text: message }] };
}
