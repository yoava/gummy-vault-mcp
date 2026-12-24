import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import type { Identity, Tools, WriteTools } from "../contracts.js";
import { decodeCursor, encodeCursor } from "../view/cursor.js";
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
        "a.md": { ok: true, bytes: 2, value: { kind: "text", path: "a.md", mediaType: "text/markdown", text: "hi", revision: "r1" } },
        "p.png": { ok: true, bytes: 1, value: { kind: "bytes", path: "p.png", mediaType: "image/png", base64: "AA==", revision: "r2" } },
        "s.svg": {
          ok: true,
          bytes: 6,
          value: { kind: "bytes", path: "s.svg", mediaType: "image/svg+xml", base64: Buffer.from("<svg/>").toString("base64"), revision: "r4" },
        },
        "d d.pdf": {
          ok: true,
          bytes: 1,
          value: { kind: "bytes", path: "d d.pdf", mediaType: "application/pdf", base64: "AA==", revision: "r3" },
        },
      };
      return Promise.resolve(byPath[args.path] ?? { ok: false, outcome: "unavailable", message: "not found" });
    },
    invalid: (who, tool) => {
      calls.push(["invalid", who, tool]);
      return Promise.resolve();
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

  it.each(["n", "\""])("TASK-041 (PRD-001.R51): the longest cursor list returns for names of %j is accepted back", async (letter) => {
    const { calls, tools } = recording();
    const folder = Array.from({ length: 15 }, () => letter.repeat(255)).join("/");
    const cursor = encodeCursor(folder, `${folder}/${letter.repeat(255)}`);
    expect(decodeCursor(cursor, folder)).toBe(`${folder}/${letter.repeat(255)}`);
    await (await connect(tools)).callTool({ name: "list", arguments: { path: folder, cursor } });
    expect(calls).toEqual([["list", caller, { path: folder, cursor }]]);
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

  it("PRD-001.R65 review: an svg is read back as text, never as an image block a client renders", async () => {
    const client = await connect(recording().tools);
    expect((await client.callTool({ name: "read", arguments: { path: "s.svg" } })).content).toEqual([{ type: "text", text: "<svg/>" }]);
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

  it("PRD-001.R19: rejects invalid arguments before calling the view, and audits the refusal", async () => {
    const { calls, tools } = recording();
    const client = await connect(tools);
    const result = await client.callTool({ name: "search", arguments: { query: "" } });
    expect(result.isError).toBe(true);
    expect((await client.callTool({ name: "read", arguments: {} })).isError).toBe(true);
    expect(calls).toEqual([
      ["invalid", caller, "search"],
      ["invalid", caller, "read"],
    ]);
  });
});

function recordingWrites() {
  const base = recording();
  const writes: WriteTools = {
    create: (who, args) => {
      base.calls.push(["create", who, args]);
      return Promise.resolve({ ok: true, value: { path: args.path, revision: "r9" }, bytes: 1, auditFailed: true });
    },
    edit: (who, args) => {
      base.calls.push(["edit", who, args]);
      return Promise.resolve({ ok: false, outcome: "conflict", message: "revision does not match the file; read it again" });
    },
    move: (who, args) => {
      base.calls.push(["move", who, args]);
      return Promise.resolve({ ok: true, value: { path: args.path, to: args.to }, bytes: 1 });
    },
    delete: (who, args) => {
      base.calls.push(["delete", who, args]);
      return Promise.resolve({ ok: true, value: { path: args.path, trash: `.trash/t/${args.path}` }, bytes: 1 });
    },
    stop: () => undefined,
  };
  return { calls: base.calls, tools: { ...base.tools, writes } };
}

describe("PRD-001.R17, R33: write tools", () => {
  it("PRD-001.R33: with writes off, no write tool is listed and a write call is refused", async () => {
    const { calls, tools } = recording();
    const client = await connect(tools);
    const names = (await client.listTools()).tools.map((tool) => tool.name).sort();
    expect(names).toEqual(["list", "read", "search"]);
    const result = await client.callTool({ name: "create", arguments: { path: "a.md", content: "x" } });
    expect(result.isError).toBe(true);
    expect(calls).toEqual([]);
    expect(await client.callTool({ name: "read", arguments: { path: "a.md" } })).toEqual({
      content: [{ type: "text", text: "hi" }],
    });
  });

  it("PRD-001.R17: write tools change data; move and delete are destructive; none is read-only", async () => {
    const client = await connect(recordingWrites().tools);
    const annotations = Object.fromEntries((await client.listTools()).tools.map((tool) => [tool.name, tool.annotations]));
    for (const name of ["create", "edit"]) {
      expect(annotations[name]).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    }
    for (const name of ["move", "delete"]) {
      expect(annotations[name]).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    }
    for (const name of ["list", "search", "read"]) {
      expect(annotations[name]).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    }
  });

  it("PRD-001.R36: with writes on, read adds the revision and writes return their value", async () => {
    const { calls, tools } = recordingWrites();
    const client = await connect(tools);
    expect(await client.callTool({ name: "read", arguments: { path: "a.md" } })).toEqual({
      content: [
        { type: "text", text: "hi" },
        { type: "text", text: JSON.stringify({ path: "a.md", revision: "r1" }) },
      ],
    });
    expect(await client.callTool({ name: "move", arguments: { path: "a.md", to: "b.md" } })).toEqual({
      content: [{ type: "text", text: JSON.stringify({ path: "a.md", to: "b.md" }) }],
    });
    expect(await client.callTool({ name: "delete", arguments: { path: "a.md" } })).toEqual({
      content: [{ type: "text", text: JSON.stringify({ path: "a.md", trash: ".trash/t/a.md" }) }],
    });
    expect(
      await client.callTool({ name: "edit", arguments: { path: "a.md", revision: "r1", old: "h", new: "H" } }),
    ).toEqual({ isError: true, content: [{ type: "text", text: "revision does not match the file; read it again" }] });
    expect(calls).toContainEqual(["edit", caller, { path: "a.md", revision: "r1", old: "h", new: "H" }]);
  });

  it("ADR-002: a committed write whose audit failed says so", async () => {
    const client = await connect(recordingWrites().tools);
    expect(await client.callTool({ name: "create", arguments: { path: "a.md", content: "x" } })).toEqual({
      content: [{ type: "text", text: JSON.stringify({ path: "a.md", revision: "r9", auditFailed: true }) }],
    });
  });
});
