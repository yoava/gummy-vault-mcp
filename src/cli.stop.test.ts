import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openFileAudit } from "./audit/file-audit.js";
import { run } from "./cli.js";
import { DEFAULT_BOUNDS, DEFAULT_TYPES } from "./config/config.js";
import type { Audit, AuditRecord, Config, Identity, Tools } from "./contracts.js";
import { fakeCrypt, rulesFromGrants } from "./policy/testing.js";
import { isTextPath, mediaTypeOf, TypeVault } from "./policy/vault.js";
import type { StatusResolver } from "./resolver/resolver.js";
import { createTools } from "./view/tools.js";
import type { Wiring } from "./wiring.js";
import type { Writer } from "./write/writer.js";

const ISSUER = "https://example.cloudflareaccess.com";
const alice: Identity = { issuer: ISSUER, subject: "alice", email: "alice@example.com" };

const access = rulesFromGrants([{ issuer: ISSUER, subject: "alice", tools: ["*"], paths: ["**"] }]);
const unused = (): Promise<never> => Promise.reject(new Error("unused"));

/** The tools over a writer whose only call is `create`. */
const toolsOver = (create: Writer["create"], audit: Audit): Tools =>
  createTools({
    vault: new TypeVault({ types: DEFAULT_TYPES }, {} as StatusResolver),
    audit,
    access,
    bounds: DEFAULT_BOUNDS,
    writes: {
      writer: { create, update: unused, move: unused, trash: unused },
      crypt: fakeCrypt(),
      textPath: (rel) => isTextPath(DEFAULT_TYPES, rel),
      mediaType: (rel) => mediaTypeOf(DEFAULT_TYPES, rel),
    },
  });

describe("PRD-001.R19, ADR-002: a stop while a write runs", () => {
  let dir: string;

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "gvm-stop-")));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("PRD-001.R19: the write finishes and is recorded before the view and the audit log close", async () => {
    const socket = join(dir, "mcp.sock");
    const file = join(dir, "audit.jsonl");
    const config = {
      bounds: DEFAULT_BOUNDS,
      http: { socket, socketMode: 0o600, allowNonLoopback: false, origins: [], paths: ["/mcp"] },
      access,
      warnings: [],
    } as unknown as Config;
    const order: string[] = [];
    let stop = (): void => undefined;
    const stopped = new Promise<void>((resolve) => {
      stop = resolve;
    });
    let dropped = (): void => undefined;
    const clientGone = new Promise<void>((resolve) => {
      dropped = resolve;
    });
    // Commits a while after the stop has dropped the client's connection.
    const create: Writer["create"] = async (_rel, _bytes, approve) => {
      const refusal = await approve?.([], ".gvm-0.md");
      if (refusal !== undefined) return { ok: false, reason: "refused", refusal };
      stop();
      await clientGone;
      await new Promise((resolve) => setTimeout(resolve, 50));
      order.push("committed");
      return { ok: true, revision: "0".repeat(64) };
    };
    const closing = (name: string, close: () => Promise<void>) => async (): Promise<void> => {
      order.push(`${name} closed`);
      await close();
    };
    const wiring: Wiring = {
      loadConfig: () => Promise.resolve(config),
      checkWrites: () => Promise.resolve(),
      audit: async () => {
        const audit = await openFileAudit({ file, keyFile: join(dir, "audit.key"), root: "/srv/example-vault" });
        return {
          append: (record) => audit.append(record),
          hashPath: (rel) => audit.hashPath(rel),
          get failed() {
            return audit.failed;
          },
          close: closing("audit", () => audit.close()),
        };
      },
      tools: (_config, audit) =>
        Promise.resolve({
          tools: toolsOver(create, audit),
          close: closing("view", () => Promise.resolve()),
        }),
      authenticate: () => () => Promise.resolve({ ok: true, identity: alice }),
      dryRun: unused,
      inspect: unused,
    };
    const err: string[] = [];
    const code = await run(["serve", "--config", "c.yaml"], { out: () => undefined, err: (line) => {
      err.push(line);
      if (!line.startsWith("listening on ")) return;
      const call = request({
        socketPath: socket,
        method: "POST",
        path: "/mcp",
        headers: { host: "localhost", "content-type": "application/json", accept: "application/json, text/event-stream" },
      });
      call.on("error", () => undefined);
      call.on("close", dropped);
      call.end(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "create", arguments: { path: "notes/n.md", content: "x" } } }));
    } }, { wiring, untilStopped: () => stopped, host: { platform: "linux", wsl: "none" } });
    // Were the write left behind, it would commit about now.
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(code).toBe(0);
    expect(err.filter((line) => line.includes("failed"))).toEqual([]);
    const records = readFileSync(file, "utf8").trimEnd().split("\n").map((line) => JSON.parse(line) as AuditRecord);
    expect(records.map(({ event, outcome, path }) => [event, outcome, path])).toEqual([
      ["config", "ok", undefined],
      ["start", "ok", undefined],
      ["create", "ok", "notes/n.md"],
    ]);
    expect(order).toEqual(["committed", "view closed", "audit closed"]);
  });
});
