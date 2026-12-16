import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { Identity, ToolResult, Tools } from "../contracts.js";
import { packageVersion } from "../version.js";

const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

const PATH = z.string().max(4096);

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
      inputSchema: { path: PATH.optional(), cursor: z.string().max(4096).optional() },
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
        "Case-insensitive literal text search over the notes you may read, optionally under a folder. " +
        "Returns path, line number and the matching line.",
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
    guarded(log, "read", async ({ path }: { path: string }) => {
      const result = await tools.read(caller, { path });
      if (!result.ok) return failure(result.message);
      const file = result.value;
      if (file.kind === "text") {
        return { content: [{ type: "text", text: file.text }] };
      }
      if (file.mediaType.startsWith("image/")) {
        return { content: [{ type: "image", data: file.base64, mimeType: file.mediaType }] };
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
        ],
      };
    }),
  );

  return server;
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
