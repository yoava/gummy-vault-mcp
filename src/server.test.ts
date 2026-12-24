import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { AuditRecord, Config, Tools } from "./contracts.js";
import { createAccessAuthenticator } from "./auth/access.js";
import { AUD, mint, TEAM, teamKeys, type Signer } from "./auth/testing.js";
import { gidMadeIn } from "./http/testing.js";
import { rulesFromGrants } from "./policy/testing.js";
import { startServer, type RunningServer } from "./server.js";

interface Reply {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

function send(
  socketPath: string,
  options: { method?: string; path?: string; headers?: [string, string][]; body?: string },
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    // Raw header list keeps duplicates; it then needs an explicit Host.
    const flat: string[] = ["host", "localhost"];
    for (const [name, value] of options.headers ?? []) flat.push(name, value);
    const req = request(
      {
        socketPath,
        method: options.method ?? "POST",
        path: options.path ?? "/mcp",
        headers: flat,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

const MCP_HEADERS: [string, string][] = [
  ["content-type", "application/json"],
  ["accept", "application/json, text/event-stream"],
];

const tools: Tools = {
  list: () =>
    Promise.resolve({
      ok: true,
      value: { entries: [{ path: "notes/a.md", kind: "file" }] },
      bytes: 10,
    }),
  search: () => Promise.resolve({ ok: true, value: { hits: [] }, bytes: 0 }),
  read: () => Promise.resolve({ ok: false, outcome: "unavailable", message: "not found" }),
  invalid: () => Promise.resolve(),
};

function config(dir: string, overrides: Partial<Config["http"]> = {}): Config {
  return {
    root: dir,
    include: [],
    exclude: [],
    types: {},
    frontmatter: [],
    tags: [],
    bounds: {
      requestBytes: 4096,
      fileBytes: 1,
      uploadBytes: 1,
      responseBytes: 1,
      searchFiles: 1,
      searchBytes: 1,
      listEntries: 1,
      timeMs: 1000,
    },
    audit: { file: join(dir, "audit.jsonl"), keyFile: join(dir, "key") },
    http: {
      socket: join(dir, "mcp.sock"),
      socketMode: 0o660,
      // The group a socket made in `dir` gets, as a load would have resolved it (TASK-021).
      ...(existsSync(dir) ? { socketGroup: gidMadeIn(dir), socketGid: gidMadeIn(dir) } : { socketGroup: 0, socketGid: 0 }),
      allowNonLoopback: false,
      origins: ["https://claude.example.com"],
      paths: ["/mcp", "/vault-a/mcp"],
      ...overrides,
    },
    cloudflare: { teamDomain: TEAM, audience: AUD },
    access: rulesFromGrants([{ issuer: TEAM, subject: "user-1", tools: ["list", "search", "read"], paths: ["**"] }]),
    accessSource: { principals: {}, roles: {}, selectors: {}, rules: [] },
    warnings: [],
    usesGitCrypt: false,
    writes: false,
  };
}

/** `http` without the named keys, as a file that never set them. */
function without(http: Config["http"], ...keys: (keyof Config["http"])[]): Config["http"] {
  return Object.fromEntries(Object.entries(http).filter(([key]) => !keys.some((k) => k === key))) as unknown as Config["http"];
}

describe("PRD-001.R22 start", () => {
  it("refuses a non-loopback host unless explicitly allowed", async () => {
    const cfg = config("/nonexistent");
    const http = { socketMode: 0o660, allowNonLoopback: false, origins: [], paths: ["/mcp"], host: "0.0.0.0", port: 0 };
    await expect(
      startServer(
        { ...cfg, http },
        {
          tools,
          audit: { append: () => Promise.resolve(), hashPath: () => "h", failed: false },
          authenticate: () => Promise.resolve({ ok: false, reason: "missing-assertion" }),
          log: () => undefined,
        },
      ),
    ).rejects.toThrow(/loopback/);
  });
});

describe("PRD-001.R22 start checks http.paths as the config reader does", () => {
  it.each([[["/mcp", "/mcp"]], [[]], [["/mcp/"]], [[`/${"a".repeat(256)}`]]])("refuses %j", async (paths) => {
    const cfg = config("/nonexistent");
    await expect(
      startServer(
        { ...cfg, http: { ...cfg.http, paths } },
        {
          tools,
          audit: { append: () => Promise.resolve(), hashPath: () => "h", failed: false },
          authenticate: () => Promise.resolve({ ok: false, reason: "missing-assertion" }),
          log: () => undefined,
        },
      ),
    ).rejects.toThrow(/http\.paths/u);
  });
});

describe("PRD-001.R22 walking skeleton over a Unix socket", () => {
  let dir: string;
  let socket: string;
  let server: RunningServer;
  let key: Signer;
  const audit: AuditRecord[] = [];

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "gvm-"));
    const team = await teamKeys();
    key = team.privateKey;
    const cfg = config(dir);
    socket = cfg.http.socket ?? "";
    server = await startServer(cfg, {
      tools,
      audit: {
        append: (r) => {
          audit.push(r);
          return Promise.resolve();
        },
        hashPath: () => "h",
        failed: false,
      },
      authenticate: createAccessAuthenticator({
        teamDomain: TEAM,
        audience: AUD,
        keys: team.keys,
      }),
      log: () => undefined,
    });
  });

  afterAll(async () => {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  });

  async function rpc(body: object, extra: [string, string][] = [], path = "/mcp") {
    const token = await mint(key);
    return send(socket, {
      path,
      headers: [...MCP_HEADERS, ["cf-access-jwt-assertion", token], ...extra],
      body: JSON.stringify(body),
    });
  }

  it("chmods the socket to http.socketMode", () => {
    expect(statSync(socket).mode & 0o777).toBe(0o660);
  });

  it("answers initialize and tools/list with read-only tools", async () => {
    const init = await rpc({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "test", version: "0" },
      },
    });
    expect(init.status).toBe(200);
    expect(init.headers["mcp-session-id"]).toBeUndefined();
    const initBody = JSON.parse(init.body) as { result: { serverInfo: { name: string } } };
    expect(initBody.result.serverInfo.name).toBe("gummy-vault-mcp");

    const list = await rpc({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    expect(list.status).toBe(200);
    const listed = JSON.parse(list.body) as {
      result: { tools: { name: string; annotations: { readOnlyHint: boolean } }[] };
    };
    expect(listed.result.tools.map((t) => t.name).sort()).toEqual(["list", "read", "search"]);
    for (const tool of listed.result.tools) expect(tool.annotations.readOnlyHint).toBe(true);
  });

  it("calls a tool through the Tools interface", async () => {
    const reply = await rpc({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "list", arguments: {} },
    });
    const body = JSON.parse(reply.body) as { result: { content: { text: string }[] } };
    expect(JSON.parse(body.result.content[0]?.text ?? "")).toEqual({
      entries: [{ path: "notes/a.md", kind: "file" }],
    });
  });

  it("answers 405 to GET and DELETE", async () => {
    const token = await mint(key);
    for (const method of ["GET", "DELETE"]) {
      const reply = await send(socket, {
        method,
        headers: [["cf-access-jwt-assertion", token]],
      });
      expect(reply.status).toBe(405);
      expect(reply.headers.allow).toBe("POST");
    }
  });

  it("PRD-001.R52: refuses a body over bounds.requestBytes with 413", async () => {
    const big = JSON.stringify({ jsonrpc: "2.0", id: 4, method: "ping", pad: "x".repeat(5000) });
    const reply = await rpc(JSON.parse(big) as object);
    expect(reply.status).toBe(413);
  });

  it("answers 403 to an Origin not configured, and audits it", async () => {
    const before = audit.length;
    const reply = await rpc({ jsonrpc: "2.0", id: 5, method: "ping" }, [
      ["origin", "https://evil.example.com"],
    ]);
    expect(reply.status).toBe(403);
    expect(audit.slice(before)).toMatchObject([
      { event: "auth", outcome: "forbidden", reason: "bad-origin", bytes: 0 },
    ]);
    const allowed = await rpc({ jsonrpc: "2.0", id: 6, method: "ping" }, [
      ["origin", "https://claude.example.com"],
    ]);
    expect(allowed.status).toBe(200);
  });

  it("PRD-001.R25: answers 401 without an assertion, and audits it", async () => {
    const before = audit.length;
    const reply = await send(socket, {
      headers: MCP_HEADERS,
      body: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "ping" }),
    });
    expect(reply.status).toBe(401);
    expect(JSON.parse(reply.body)).toEqual({ error: "unauthorized" });
    expect(audit.slice(before)).toMatchObject([
      { event: "auth", outcome: "unauthenticated", reason: "missing-assertion" },
    ]);
  });

  it("PRD-001.R30: answers 403 to a caller with no grant, and audits it", async () => {
    const before = audit.length;
    const token = await mint(key, { sub: "user-2" });
    const reply = await send(socket, {
      headers: [...MCP_HEADERS, ["cf-access-jwt-assertion", token]],
      body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "ping" }),
    });
    expect(reply.status).toBe(403);
    expect(JSON.parse(reply.body)).toEqual({ error: "forbidden" });
    expect(audit.slice(before)).toEqual([
      expect.objectContaining({ event: "auth", outcome: "forbidden", reason: "no-grant", identity: `${TEAM}#user-2` }),
    ]);
  });

  it("TASK-041 (PRD-001.R19, R25): an Expect header other than 100-continue skips neither sign-in nor the audit", async () => {
    const before = audit.length;
    const ping = { jsonrpc: "2.0", id: 1, method: "ping" };
    const reply = await send(socket, { headers: [...MCP_HEADERS, ["expect", "x-unknown"]], body: JSON.stringify(ping) });
    expect(reply.status).toBe(401);
    expect(audit.slice(before)).toMatchObject([{ event: "auth", outcome: "unauthenticated", reason: "missing-assertion" }]);
    expect((await rpc(ping, [["expect", "x-unknown"]])).status).toBe(200);
  });

  it("PRD-001.R25: answers 401 to two assertion headers", async () => {
    const token = await mint(key);
    const reply = await send(socket, {
      headers: [
        ...MCP_HEADERS,
        ["cf-access-jwt-assertion", token],
        ["cf-access-jwt-assertion", token],
      ],
      body: JSON.stringify({ jsonrpc: "2.0", id: 8, method: "ping" }),
    });
    expect(reply.status).toBe(401);
    expect(audit.at(-1)).toMatchObject({ reason: "duplicate-assertion" });
  });

  it("PRD-001.R25: sees a duplicate assertion past 2000 other headers", async () => {
    const token = await mint(key);
    const filler: [string, string][] = Array.from({ length: 2100 }, (_, i) => [`x${String(i)}`, "1"]);
    const reply = await send(socket, {
      headers: [
        ...MCP_HEADERS,
        ["cf-access-jwt-assertion", token],
        ...filler,
        ["cf-access-jwt-assertion", token],
      ],
      body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "ping" }),
    });
    expect(reply.status).toBe(401);
    expect(audit.at(-1)).toMatchObject({ reason: "duplicate-assertion" });
  });

  it("refuses a JSON-RPC batch and marks MCP responses no-store", async () => {
    const batch = await rpc([{ jsonrpc: "2.0", id: 10, method: "ping" }]);
    expect(batch.status).toBe(400);
    const single = await rpc({ jsonrpc: "2.0", id: 11, method: "ping" });
    expect(single.status).toBe(200);
    expect(single.headers["cache-control"]).toBe("no-store");
  });

  it("PRD-001.R52: refuses a chunked body over the cap without Content-Length", async () => {
    const token = await mint(key);
    const reply = await new Promise<number>((resolve, reject) => {
      const req = request(
        {
          socketPath: socket,
          method: "POST",
          path: "/mcp",
          headers: { ...Object.fromEntries(MCP_HEADERS), "cf-access-jwt-assertion": token },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on("error", reject);
      for (let i = 0; i < 10; i += 1) req.write("x".repeat(1000));
      req.end();
    });
    expect(reply).toBe(413);
  });

  it("PRD-001.R65: every response is JSON marked nosniff, so no vault bytes are served as a page", async () => {
    const token = await mint(key);
    const replies = [
      await rpc({ jsonrpc: "2.0", id: 12, method: "tools/call", params: { name: "list", arguments: {} } }),
      await rpc([{ jsonrpc: "2.0", id: 13, method: "ping" }]),
      await rpc({ jsonrpc: "2.0", id: 14, method: "ping", pad: "x".repeat(5000) }),
      await rpc({ jsonrpc: "2.0", id: 15, method: "ping" }, [["origin", "https://evil.example.com"]]),
      await send(socket, { headers: MCP_HEADERS, body: "{}" }),
      await send(socket, { path: "/other", headers: [["cf-access-jwt-assertion", token]] }),
      await send(socket, { method: "GET", headers: [["cf-access-jwt-assertion", token]] }),
    ];
    expect(replies.map((reply) => reply.status)).toEqual([200, 400, 413, 403, 401, 404, 405]);
    for (const reply of replies) {
      expect(reply.headers["x-content-type-options"]).toBe("nosniff");
      expect(reply.headers["content-type"]).toMatch(/^application\/json/u);
      expect(reply.headers["content-disposition"]).toBeUndefined();
    }
  });

  it("serves MCP at every configured path and only there", async () => {
    expect((await rpc({ jsonrpc: "2.0", id: 21, method: "ping" }, [], "/vault-a/mcp")).status).toBe(200);
    expect((await rpc({ jsonrpc: "2.0", id: 22, method: "ping" }, [], "/vault-a")).status).toBe(404);
    expect((await rpc({ jsonrpc: "2.0", id: 23, method: "ping" }, [], "/vault-a/mcp/")).status).toBe(404);
    expect((await rpc({ jsonrpc: "2.0", id: 24, method: "ping" }, [], "/vault-a/mcp?x=1")).status).toBe(200);
  });

  it("serves a query holding an encoded %23, which is no fragment", async () => {
    expect((await rpc({ jsonrpc: "2.0", id: 26, method: "ping" }, [], "/mcp?x=%23f")).status).toBe(200);
  });

  it("PRD-001.R25: answers 401, not the fragment's 404, to a target holding # without an assertion", async () => {
    const reply = await send(socket, {
      path: "/mcp#f",
      headers: MCP_HEADERS,
      body: JSON.stringify({ jsonrpc: "2.0", id: 27, method: "ping" }),
    });
    expect(reply.status).toBe(401);
  });

  it.each(["/x/../mcp", "/vault-a/%2e%2e/mcp", "/./mcp", "//x/mcp", "http://x/mcp", "/vault-a\\mcp", "/mcp#f", "/mcp?#f", "/mcp?x#f"])(
    "answers 404 for %s, which a URL parser would resolve onto a configured path",
    async (path) => {
      expect((await rpc({ jsonrpc: "2.0", id: 25, method: "ping" }, [], path)).status).toBe(404);
    },
  );

  it("answers 404 off the MCP path, after authentication", async () => {
    const token = await mint(key);
    const reply = await send(socket, {
      path: "/other",
      headers: [["cf-access-jwt-assertion", token]],
    });
    expect(reply.status).toBe(404);
  });
});

describe("TASK-006 AC-5 (PRD-001.R9, W31): startServer judges the socket mode of a supplied Config", () => {
  const options = {
    tools,
    audit: { append: () => Promise.resolve(), hashPath: () => "h", failed: false },
    authenticate: () => Promise.resolve({ ok: false as const, reason: "missing-assertion" as const }),
    log: () => undefined,
  };

  it.each([0o604, 0o666].map((m) => [m.toString(8), m] as const))("TASK-006 AC-5: socket mode %s is refused before the socket exists", async (_octal, socketMode) => {
    const dir = mkdtempSync(join(tmpdir(), "gvm-mode-"));
    try {
      const cfg = config(dir, { socketMode });
      await expect(startServer(cfg, options)).rejects.toThrow(
        "http.socketMode: gives other users access to the socket, which serve refuses; set 0o600, or 0o660 with http.socketGroup for a group",
      );
      expect(existsSync(join(dir, "mcp.sock"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("TASK-021 AC-2: a group socket without socketGroup is refused before the socket exists, naming the key and both fixes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gvm-mode-"));
    try {
      const http = without(config(dir, { socketMode: 0o660 }).http, "socketGroup", "socketGid");
      await expect(startServer({ ...config(dir), http }, options)).rejects.toThrow(
        "http.socketGroup: required when http.socketMode gives the group access, so the start can check which group gets it; set socketGroup to the group that may connect (a name or a gid), or set socketMode 0o600",
      );
      expect(existsSync(join(dir, "mcp.sock"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("TASK-021 AC-3: a group never resolved by a load, or another group than the socket would get, is refused before the socket exists", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gvm-mode-"));
    try {
      const { socketGid } = config(dir).http;
      const unresolved = without(config(dir).http, "socketGid");
      await expect(startServer({ ...config(dir), http: { ...unresolved, socketGroup: "mcp" } }, options)).rejects.toThrow("http.socketGroup: mcp was not resolved to a gid");
      const other = (socketGid ?? 0) + 1;
      await expect(startServer(config(dir, { socketMode: 0o600, socketGroup: other, socketGid: other }), options)).rejects.toThrow(
        `not gid ${String(other)}; give the socket's folder that group`,
      );
      expect(existsSync(join(dir, "mcp.sock"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("TASK-021 AC-1: socketGroup with TCP listening is refused", async () => {
    const http = without(config("/nonexistent").http, "socket");
    await expect(startServer({ ...config("/nonexistent"), http: { ...http, host: "127.0.0.1", port: 0 } }, options)).rejects.toThrow(
      "http.socketGroup: applies only to http.socket",
    );
  });

  it("TASK-021 AC-5: a 0o600 socket without socketGroup starts as before", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gvm-mode-"));
    try {
      const http = without(config(dir, { socketMode: 0o600 }).http, "socketGroup", "socketGid");
      const server = await startServer({ ...config(dir), http }, options);
      expect(statSync(join(dir, "mcp.sock")).mode & 0o777).toBe(0o600);
      await server.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("TASK-006 AC-5: a 0o660 group socket starts, its group checked (TASK-021 AC-3)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gvm-mode-"));
    try {
      const server = await startServer(config(dir, { socketMode: 0o660 }), options);
      expect(statSync(join(dir, "mcp.sock")).mode & 0o777).toBe(0o660);
      await server.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("TASK-041 (PRD-001.R19): a stop waits for the calls it accepted", () => {
  const identity = { issuer: TEAM, subject: "user-1" };
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "read", arguments: { path: "a.md" } } });
  let dir: string;
  let records: string[];
  /** Set once the caller's store is closed, as `serve` closes the audit log after the server. */
  let closed: boolean;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "gvm-stop-"));
    records = [];
    closed = false;
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  /** Starts a server, posts one call, stops the server once `reached` resolves, then closes the store. */
  async function stopDuring(reached: Promise<void>, read: Tools["read"], authenticate: () => Promise<void>): Promise<void> {
    const cfg = config(dir);
    const server = await startServer(cfg, {
      tools: { ...tools, read },
      audit: { append: (r) => (records.push(`${r.event} ${closed ? "lost" : "kept"}`), Promise.resolve()), hashPath: () => "h", failed: false },
      authenticate: async () => {
        await authenticate();
        return { ok: true, identity };
      },
      log: () => undefined,
    });
    const reply = send(cfg.http.socket ?? "", { headers: MCP_HEADERS, body }).then(
      () => "answered",
      () => "dropped",
    );
    await reached;
    await server.close();
    closed = true;
    expect(await reply).toBe("dropped");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  it("TASK-041: a running tool finishes, its record included, before close resolves", async () => {
    let started = (): void => undefined;
    const running = new Promise<void>((resolve) => (started = resolve));
    await stopDuring(
      running,
      async () => {
        started();
        await new Promise((resolve) => setTimeout(resolve, 50));
        records.push(`read ${closed ? "lost" : "kept"}`);
        return { ok: false, outcome: "unavailable", message: "not found" };
      },
      () => Promise.resolve(),
    );
    expect(records).toEqual(["read kept"]);
  });

  it("TASK-041: a request still signing in is recorded before close resolves, and no tool runs", async () => {
    let started = (): void => undefined;
    const signingIn = new Promise<void>((resolve) => (started = resolve));
    await stopDuring(
      signingIn,
      () => (records.push("ran"), Promise.reject(new Error("unused"))),
      async () => {
        started();
        await new Promise((resolve) => setTimeout(resolve, 50));
      },
    );
    expect(records).toEqual(["request kept"]);
  });
});
