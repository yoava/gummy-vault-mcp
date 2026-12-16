import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Audit, AuditRecord } from "./contracts.js";
import { createAccessAuthenticator } from "./auth/access.js";
import { AUD, mint, TEAM, teamKeys, type Signer } from "./auth/testing.js";
import { startServer, type RunningServer } from "./server.js";
import { wiring, type Closable } from "./wiring.js";

const VAULT = fileURLToPath(new URL("../test/fixtures/sample-vault", import.meta.url));

/** End to end over the real components; the resolver runs on Linux only. */
describe.skipIf(process.platform !== "linux")("PRD-001.R45 end to end over a Unix socket", () => {
  let dir: string;
  let socket: string;
  let auditFile: string;
  let key: Signer;
  let server: RunningServer;
  let audit: Audit & Closable;
  let view: Closable;
  let id = 0;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "gvm-e2e-"));
    socket = join(dir, "mcp.sock");
    auditFile = join(dir, "audit.jsonl");
    const configFile = join(dir, "config.yaml");
    // searchFiles equals the three text files: search fails if it opens the image or the PDF.
    writeFileSync(
      configFile,
      [
        `root: ${VAULT}`,
        "bounds:",
        "  searchFiles: 3",
        "audit:",
        `  file: ${auditFile}`,
        `  keyFile: ${join(dir, "audit.key")}`,
        "http:",
        `  socket: ${socket}`,
        "cloudflare:",
        `  teamDomain: ${TEAM}`,
        `  audience: ${AUD}`,
        "grants:",
        `  - issuer: ${TEAM}`,
        "    subject: user-1",
        "    tools: [list, search, read]",
        '    paths: ["**"]',
        "",
      ].join("\n"),
    );
    const team = await teamKeys();
    key = team.privateKey;
    const config = await wiring.loadConfig(configFile);
    audit = await wiring.audit(config);
    const opened = await wiring.tools(config, audit);
    view = opened;
    server = await startServer(config, {
      audit,
      tools: opened.tools,
      authenticate: createAccessAuthenticator({ teamDomain: TEAM, audience: AUD, keys: team.keys }),
      log: () => undefined,
    });
  });

  afterAll(async () => {
    await server.close();
    await view.close();
    await audit.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function auditLines(): AuditRecord[] {
    return readFileSync(auditFile, "utf8")
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => JSON.parse(line) as AuditRecord);
  }

  async function post(method: string, params: object, subject = "user-1") {
    id += 1;
    const token = await mint(key, { sub: subject });
    const body = JSON.stringify({ jsonrpc: "2.0", id, method, params });
    return new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = request(
        {
          socketPath: socket,
          method: "POST",
          path: "/mcp",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            "cf-access-jwt-assertion": token,
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () => {
            resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") });
          });
        },
      );
      req.on("error", reject);
      req.end(body);
    });
  }

  /** Calls one tool; checks it wrote exactly one audit line and returns both. */
  async function call(name: string, args: object) {
    const before = auditLines().length;
    const reply = await post("tools/call", { name, arguments: args });
    expect(reply.status).toBe(200);
    const result = (JSON.parse(reply.body) as {
      result: { isError?: boolean; content: { text?: string }[] };
    }).result;
    const written = auditLines().slice(before);
    expect(written).toHaveLength(1);
    return { result, text: result.content[0]?.text ?? "", record: written[0] };
  }

  it("answers initialize and tools/list without touching the audit log", async () => {
    const before = auditLines().length;
    const init = await post("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "e2e", version: "0" },
    });
    expect(init.status).toBe(200);
    expect(JSON.parse(init.body)).toMatchObject({ result: { serverInfo: { name: "gummy-vault-mcp" } } });
    const listed = await post("tools/list", {});
    expect(listed.status).toBe(200);
    const names = (JSON.parse(listed.body) as { result: { tools: { name: string }[] } }).result.tools
      .map((tool) => tool.name)
      .sort();
    expect(names).toEqual(["list", "read", "search"]);
    expect(auditLines()).toHaveLength(before);
  });

  it("lists servable entries only", async () => {
    const root = await call("list", {});
    expect(JSON.parse(root.text)).toEqual({
      entries: [
        { path: "images", kind: "folder" },
        { path: "notes", kind: "folder" },
        { path: "readme.txt", kind: "file" },
      ],
    });
    expect(root.record).toMatchObject({ event: "list", identity: `${TEAM}#user-1`, outcome: "ok" });
    const notes = await call("list", { path: "notes" });
    expect(JSON.parse(notes.text)).toEqual({
      entries: [
        { path: "notes/projects", kind: "folder" },
        { path: "notes/welcome.md", kind: "file" },
      ],
    });
  });

  it("searches text files only, never the dot folder, an unknown type, an image or a PDF", async () => {
    const { result, text, record } = await call("search", { query: "GARDEN" });
    expect(result.isError).toBeUndefined();
    const hits = (JSON.parse(text) as { hits: { path: string }[] }).hits.map((hit) => hit.path);
    expect(hits).toEqual(["notes/projects/plan.md", "notes/welcome.md"]);
    expect(record).toMatchObject({ event: "search", outcome: "ok" });
    expect(JSON.stringify(record)).not.toContain("GARDEN");
  });

  it("reads a note as text, an image as image content and a PDF as a blob", async () => {
    const note = await call("read", { path: "notes/welcome.md" });
    expect(note.result.content).toEqual([
      { type: "text", text: "# Welcome\n\nThis sample note describes an example garden.\n" },
    ]);
    expect(note.record).toMatchObject({ event: "read", path: "notes/welcome.md", outcome: "ok" });
    const image = await call("read", { path: "images/diagram.png" });
    expect(image.result.content).toEqual([
      {
        type: "image",
        mimeType: "image/png",
        data: readFileSync(join(VAULT, "images/diagram.png")).toString("base64"),
      },
    ]);
    const pdf = await call("read", { path: "images/sample.pdf" });
    expect(pdf.result.content).toEqual([
      {
        type: "resource",
        resource: {
          uri: "vault:///images/sample.pdf",
          mimeType: "application/pdf",
          blob: readFileSync(join(VAULT, "images/sample.pdf")).toString("base64"),
        },
      },
    ]);
  });

  it("answers the same not found for a dot folder file, an unknown type and a missing file", async () => {
    const dot = await call("read", { path: ".private/secret.md" });
    const unknown = await call("read", { path: "notes/data.xyz" });
    const missing = await call("read", { path: "notes/absent.md" });
    for (const reply of [dot, unknown, missing]) {
      expect(reply.result).toEqual({ isError: true, content: [{ type: "text", text: "not found" }] });
      expect(reply.record?.path).toBeUndefined();
    }
    expect(dot.record).toMatchObject({ outcome: "unavailable", rule: "dot" });
    expect(unknown.record).toMatchObject({ outcome: "unavailable", rule: "type" });
    expect(dot.record?.pathHash).toMatch(/^[0-9a-f]{64}$/u);
  });

  it("PRD-001.R30: answers 403 to a caller with no grant, writing one audit line", async () => {
    const before = auditLines().length;
    const reply = await post("tools/call", { name: "read", arguments: { path: "notes/welcome.md" } }, "user-2");
    expect(reply.status).toBe(403);
    expect(auditLines().slice(before)).toEqual([
      expect.objectContaining({ event: "auth", outcome: "forbidden", reason: "no-grant", identity: `${TEAM}#user-2` }),
    ]);
  });
});
