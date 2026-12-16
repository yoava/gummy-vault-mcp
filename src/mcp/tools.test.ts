import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import type { Identity, Tools } from "../contracts.js";
import { createMcpServer } from "./tools.js";

const caller: Identity = { issuer: "https://example.cloudflareaccess.com", subject: "user-1" };

async function connect(tools: Tools) {
  const server = createMcpServer(tools, caller);
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(b);
  return client;
}

function recording() {
  const calls: unknown[] = [];
  const tools: Tools = {
    list: (who, args) => {
      calls.push(["list", who, args]);
      return Promise.resolve({ ok: true, value: { entries: [] }, bytes: 2 });
    },
    search: (who, args) => {
      calls.push(["search", who, args]);
      return Promise.resolve({ ok: false, outcome: "limit", message: "search limit reached; narrow the path" });
    },
    read: (who, args) => {
      calls.push(["read", who, args]);
      const byPath: Record<string, Awaited<ReturnType<Tools["read"]>>> = {
        "a.md": { ok: true, bytes: 2, value: { kind: "text", path: "a.md", mediaType: "text/markdown", text: "hi" } },
        "p.png": { ok: true, bytes: 1, value: { kind: "bytes", path: "p.png", mediaType: "image/png", base64: "AA==" } },
        "d d.pdf": {
          ok: true,
          bytes: 1,
          value: { kind: "bytes", path: "d d.pdf", mediaType: "application/pdf", base64: "AA==" },
        },
      };
      return Promise.resolve(byPath[args.path] ?? { ok: false, outcome: "unavailable", message: "not found" });
    },
  };
  return { calls, tools };
}

describe("PRD-001.R10 MCP tool mapping", () => {
  it("passes the verified caller and only the given arguments", async () => {
    const { calls, tools } = recording();
    const client = await connect(tools);
    await client.callTool({ name: "list", arguments: {} });
    await client.callTool({ name: "list", arguments: { path: "notes", cursor: "c" } });
    await client.callTool({ name: "search", arguments: { query: "x", limit: 5 } });
    expect(calls).toEqual([
      ["list", caller, {}],
      ["list", caller, { path: "notes", cursor: "c" }],
      ["search", caller, { query: "x", limit: 5 }],
    ]);
  });

  it("returns tool failures as errors with the view's message only", async () => {
    const client = await connect(recording().tools);
    expect(await client.callTool({ name: "search", arguments: { query: "x" } })).toEqual({
      isError: true,
      content: [{ type: "text", text: "search limit reached; narrow the path" }],
    });
    expect(await client.callTool({ name: "read", arguments: { path: "missing.md" } })).toEqual({
      isError: true,
      content: [{ type: "text", text: "not found" }],
    });
  });

  it("returns text, images and other bytes in their MCP content types", async () => {
    const client = await connect(recording().tools);
    expect((await client.callTool({ name: "read", arguments: { path: "a.md" } })).content).toEqual([
      { type: "text", text: "hi" },
    ]);
    expect((await client.callTool({ name: "read", arguments: { path: "p.png" } })).content).toEqual([
      { type: "image", data: "AA==", mimeType: "image/png" },
    ]);
    expect((await client.callTool({ name: "read", arguments: { path: "d d.pdf" } })).content).toEqual([
      {
        type: "resource",
        resource: { uri: "vault:///d%20d.pdf", mimeType: "application/pdf", blob: "AA==" },
      },
    ]);
  });

  it("PRD-001.R19: hides a thrown error's text from the caller", async () => {
    const logged: string[] = [];
    const tools: Tools = {
      ...recording().tools,
      read: () => Promise.reject(new Error("EACCES: /srv/private/audit.jsonl")),
    };
    const server = createMcpServer(tools, caller, (l) => logged.push(l));
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    const client = new Client({ name: "test", version: "0" });
    await client.connect(b);
    expect(await client.callTool({ name: "read", arguments: { path: "a.md" } })).toEqual({
      isError: true,
      content: [{ type: "text", text: "internal error" }],
    });
    expect(logged).toEqual(["read failed: Error"]);
  });

  it("rejects invalid arguments before calling the view", async () => {
    const { calls, tools } = recording();
    const client = await connect(tools);
    const result = await client.callTool({ name: "search", arguments: { query: "" } });
    expect(result.isError).toBe(true);
    expect(calls).toEqual([]);
  });
});
