import { mkdtempSync, rmSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FakeAudit } from "../audit/testing.js";
import type { Tools, WriteTools } from "../contracts.js";
import { createHandler } from "./handler.js";
import { InFlight } from "./in-flight.js";

const LIMIT = 4096;
const WRITE_NAMES = ["create", "edit", "move", "delete"];

const done = () => Promise.resolve({ ok: false, outcome: "unavailable", message: "not found" } as const);
const readTools: Tools = { list: done, search: done, read: done, invalid: () => Promise.resolve() };
const writeTools: WriteTools = { create: done, edit: done, move: done, delete: done, stop: () => undefined };

let dir: string;
let socketPath: string;
let server: Server;
let audit: FakeAudit;
let log: string[];
let accepted: Socket[];
let tools: Tools;
let signIn: () => Promise<void>;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "gvm-"));
  socketPath = join(dir, "mcp.sock");
  audit = new FakeAudit();
  log = [];
  accepted = [];
  tools = readTools;
  signIn = () => Promise.resolve();
  const handler = createHandler({
    origins: [],
    paths: ["/mcp"],
    requestBytes: LIMIT,
    authenticate: async () => {
      await signIn();
      return { ok: true, identity: { issuer: "https://example.com", subject: "user-1" } };
    },
    granted: () => true,
    audit,
    get tools() {
      return tools;
    },
    inFlight: new InFlight(),
    log: (line) => log.push(line),
  });
  server = createServer(handler);
  server.on("checkContinue", handler);
  server.on("connection", (socket) => accepted.push(socket));
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  rmSync(dir, { recursive: true, force: true });
});

function post(body: string | Buffer): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        socketPath,
        method: "POST",
        path: "/mcp",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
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

const call = (params: unknown) => post(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params }));

const refusal = (reason: string, outcome = "invalid") => ({
  time: expect.any(String) as string,
  event: "request",
  identity: "https://example.com#user-1",
  bytes: 0,
  outcome,
  reason,
});

/** A raw client that never closes its side on its own, so only the server can end the connection. */
function raw(head: readonly string[], body = "") {
  const socket = connect({ path: socketPath, allowHalfOpen: true });
  let received = "";
  socket.setEncoding("latin1");
  socket.on("data", (text: string) => (received += text));
  socket.on("error", () => undefined);
  // One write: a server that has answered and gone would fail a second one and lose the reply.
  socket.write(["POST /mcp HTTP/1.1", "Host: localhost", ...head, "", body].join("\r\n"));
  return { socket, received: () => received };
}

async function until(condition: () => boolean): Promise<void> {
  await expect.poll(condition, { timeout: 2000, interval: 5 }).toBe(true);
}

describe("TASK-025 AC-1 (PRD-001.R19): a call no tool handles is audited", () => {
  it("TASK-025 AC-1: an unregistered or missing tool name is audited once, without the name", async () => {
    const names = ["no-such-tool\ninjected", "constructor", "x".repeat(2000), ...WRITE_NAMES];
    for (const name of names) {
      const before = audit.records.length;
      const reply = await call({ name, arguments: {} });
      expect(reply.body).toContain('"isError":true');
      expect(audit.records.slice(before)).toStrictEqual([refusal("unknown-tool")]);
    }
    await call({});
    expect(audit.records.at(-1)).toStrictEqual(refusal("unknown-tool"));
    expect(audit.records).toHaveLength(names.length + 1);
  });

  it.each([false, true])("TASK-025 AC-1: no tool that tools/list names is unknown (writes %s)", async (writes) => {
    tools = writes ? { ...readTools, writes: writeTools } : readTools;
    const listed = await post(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }));
    const names = (JSON.parse(listed.body) as { result: { tools: { name: string }[] } }).result.tools.map((t) => t.name);
    expect(names).toHaveLength(writes ? 7 : 3);
    for (const name of names) await call({ name, arguments: {} });
    expect(audit.records.filter((r) => r.reason === "unknown-tool")).toEqual([]);
  });

  it("TASK-025 AC-1: a body that is not JSON and a batch are audited", async () => {
    expect((await post("{not json")).status).toBe(400);
    expect((await post(JSON.stringify([{ jsonrpc: "2.0", id: 1, method: "ping" }]))).status).toBe(400);
    expect(audit.records).toStrictEqual([refusal("bad-request"), refusal("bad-request")]);
  });

  it("TASK-051 AC-1: a body that is not valid UTF-8 is refused and audited", async () => {
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "no-such-tool", arguments: { a: "caf\u00E9" } } });
    expect((await post(Buffer.from(body, "latin1"))).status).toBe(400);
    expect(audit.records).toStrictEqual([refusal("bad-request")]);
    expect((await post(Buffer.from(body, "utf8"))).status).toBe(200);
  });

  it("TASK-025 AC-1: the error is still sent when the record cannot be written", async () => {
    audit.failing = true;
    expect((await post("{not json")).status).toBe(400);
    expect((await post("[]")).status).toBe(400);
    expect((await call({ name: "no-such-tool" })).body).toContain('"isError":true');
    expect(audit.attempts).toBe(3);
    expect(log).toEqual(Array(3).fill("audit append failed for a refused request"));
  });
});

describe("TASK-025 AC-2 (PRD-001.R52): 100 Continue follows the declared-size check", () => {
  it("TASK-025 AC-2: a declared length over the limit gets 413 and no continue", async () => {
    const client = raw([`Content-Length: ${String(LIMIT + 1)}`, "Expect: 100-continue"]);
    await until(() => client.socket.readableEnded);
    expect(client.received()).toMatch(/^HTTP\/1\.1 413 /);
    expect(client.received()).not.toContain("100 Continue");
    client.socket.destroy();
  });

  it("TASK-025 AC-2: a declared length within the limit gets the continue", async () => {
    const client = raw(["Content-Length: 2", "Expect: 100-continue"]);
    await until(() => client.received().startsWith("HTTP/1.1 100 Continue"));
    client.socket.destroy();
  });
});

describe("TASK-025 AC-3 (PRD-001.R52): the body read ends with the request", () => {
  it("TASK-025 AC-3: a client gone before the end of its body settles the read", async () => {
    const client = raw(["Content-Length: 100", "Expect: 100-continue"]);
    await until(() => client.received().includes("100 Continue"));
    client.socket.end("partial", () => client.socket.destroy());
    await until(() => audit.records.length === 1);
    expect(audit.records).toStrictEqual([refusal("bad-request")]);
    expect(log).toEqual([]);
  });

  it("TASK-025 AC-3: a client gone during sign-in, before the read starts, settles it too", async () => {
    let release = (): void => undefined;
    let waiting = false;
    signIn = () =>
      new Promise((resolve) => {
        waiting = true;
        release = resolve;
      });
    const client = raw(["Content-Length: 100"]);
    await until(() => waiting);
    client.socket.destroy();
    await until(() => accepted[0]?.destroyed === true);
    release();
    await until(() => audit.records.length === 1);
    expect(audit.records).toStrictEqual([refusal("bad-request")]);
  });

  // Node's own handling of `Connection: close`: no server code to destroy the socket.
  it.each([
    ["a declared length", [`Content-Length: ${String(LIMIT * 1000)}`], "x".repeat(100)],
    ["a chunked body", ["Transfer-Encoding: chunked"], `${(LIMIT + 1).toString(16)}\r\n${"x".repeat(LIMIT + 1)}\r\n`],
  ])("TASK-025 AC-3: after 413 for %s the server destroys the socket, the body unfinished", async (_, head, part) => {
    const client = raw(head, part);
    await until(() => client.socket.readableEnded && accepted[0]?.destroyed === true);
    expect(client.received()).toMatch(/^HTTP\/1\.1 413 /);
    expect(client.received()).toContain("Connection: close");
    expect(client.socket.writableEnded).toBe(false);
    client.socket.destroy();
  });
});

const MCP = { "content-type": "application/json", accept: "application/json, text/event-stream" };

function send(options: { method?: string; path?: string; headers?: Record<string, string>; body?: string }): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request(
      { socketPath, method: options.method ?? "POST", path: options.path ?? "/mcp", headers: options.headers ?? MCP },
      (res) => {
        res.resume();
        res.on("end", () => {
          resolve(res.statusCode ?? 0);
        });
      },
    );
    req.on("error", reject);
    req.end(options.body);
  });
}

const rpc = (method: string, params?: unknown) => JSON.stringify({ jsonrpc: "2.0", id: 1, method, params });
const SECRET = "caller-text";

describe("TASK-025 AC-4 (PRD-001.R19): every other refusal after sign-in is audited", () => {
  it.each([
    ["a declared length over the limit", { body: "x".repeat(LIMIT + 1) }, 413, "over-limit", "limit"],
    ["an unknown path", { path: `/${SECRET}` }, 404, "unknown-path", "unavailable"],
    ["another method", { method: "DELETE" }, 405, "bad-method", "invalid"],
    ["a wrong Accept", { headers: { ...MCP, accept: SECRET }, body: rpc("ping") }, 406, "bad-request", "invalid"],
    ["a wrong Content-Type", { headers: { ...MCP, "content-type": SECRET }, body: rpc("ping") }, 415, "bad-request", "invalid"],
    ["an unsupported protocol version", { headers: { ...MCP, "mcp-protocol-version": SECRET }, body: rpc("ping") }, 400, "bad-request", "invalid"],
    ["an invalid JSON-RPC message", { body: JSON.stringify({ [SECRET]: 1 }) }, 400, "bad-request", "invalid"],
    ["non-object arguments", { body: rpc("tools/call", { name: "read", arguments: SECRET }) }, 200, "bad-request", "invalid"],
    ["an unknown method", { body: rpc(SECRET) }, 200, "bad-request", "invalid"],
  ])("TASK-025 AC-4: %s is one record with a fixed reason", async (_, options, status, reason, outcome) => {
    expect(await send(options)).toBe(status);
    await until(() => audit.records.length > 0);
    expect(audit.records).toStrictEqual([refusal(reason, outcome)]);
  });

  it("TASK-025 AC-4: a chunked body over the limit is one over-limit record", async () => {
    const client = raw(["Transfer-Encoding: chunked"], `${(LIMIT + 1).toString(16)}\r\n${"x".repeat(LIMIT + 1)}\r\n`);
    await until(() => client.socket.readableEnded);
    expect(audit.records).toStrictEqual([refusal("over-limit", "limit")]);
    client.socket.destroy();
  });

  it("TASK-025 AC-4: an unknown tool the SDK also refuses is recorded once", async () => {
    expect(await send({ body: rpc("tools/call", { name: SECRET, arguments: SECRET }) })).toBe(200);
    expect(await send({ headers: { ...MCP, accept: "text/plain" }, body: rpc("tools/call", { name: SECRET }) })).toBe(406);
    expect(audit.records).toStrictEqual([refusal("unknown-tool"), refusal("unknown-tool")]);
  });

  it("TASK-025 AC-4: a served request and a notification add no record", async () => {
    expect(await send({ body: rpc("ping") })).toBe(200);
    expect(await send({ body: rpc("tools/list") })).toBe(200);
    expect(await send({ body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) })).toBe(202);
    expect(audit.records).toEqual([]);
  });

  it("TASK-025 AC-4: each refusal is still sent when its record cannot be written", async () => {
    audit.failing = true;
    expect(await send({ path: "/other" })).toBe(404);
    expect(await send({ method: "DELETE" })).toBe(405);
    expect(await send({ body: "x".repeat(LIMIT + 1) })).toBe(413);
    expect(await send({ headers: { ...MCP, accept: "text/plain" }, body: rpc("ping") })).toBe(406);
    expect(await send({ body: rpc("no/such") })).toBe(200);
    await until(() => audit.attempts === 5);
    expect(log).toEqual(Array(5).fill("audit append failed for a refused request"));
  });
});

/** A request as raw text, for a second one behind it in the same write. */
const pipelined = (path: string, body: string) =>
  [
    `POST ${path} HTTP/1.1`,
    "Host: localhost",
    ...Object.entries(MCP).map(([name, value]) => `${name}: ${value}`),
    `Content-Length: ${String(Buffer.byteLength(body))}`,
    "",
    body,
  ].join("\r\n");

describe("TASK-025 AC-4: a tool's own record stays the only one", () => {
  it.each([
    ["a served call", { path: "a.md" }, "ok"],
    ["a call with invalid arguments", { path: 5 }, "invalid-arguments"],
  ])("TASK-025 AC-4: %s is recorded by the tool alone", async (_, args, reason) => {
    const own = { time: "t", event: "read", bytes: 0, outcome: "ok" } as const;
    tools = {
      ...readTools,
      read: async () => {
        await audit.append({ ...own, reason: "ok" });
        return done();
      },
      invalid: () => audit.append({ ...own, reason: "invalid-arguments" }),
    };
    expect((await call({ name: "read", arguments: args })).status).toBe(200);
    expect(audit.records).toStrictEqual([{ ...own, reason }]);
  });

  it("TASK-025 AC-4: a tools/call sent as a notification runs nothing and is recorded once", async () => {
    let ran = 0;
    tools = { ...readTools, read: () => (ran++, done()) };
    const notify = (name: string) => JSON.stringify({ jsonrpc: "2.0", method: "tools/call", params: { name, arguments: { path: "a.md" } } });
    expect(await send({ body: notify("read") })).toBe(202);
    expect(await send({ body: notify(SECRET) })).toBe(202);
    expect(ran).toBe(0);
    expect(audit.records).toStrictEqual([refusal("bad-request"), refusal("unknown-tool")]);
  });
});

describe("TASK-025 AC-2 (PRD-001.R52): a body of exactly the limit is served", () => {
  const body = rpc("ping").padEnd(LIMIT, " ");

  it("TASK-025 AC-2: with a declared length", async () => {
    expect(await send({ headers: { ...MCP, "content-length": String(LIMIT) }, body })).toBe(200);
  });

  it("TASK-025 AC-2: chunked", async () => {
    expect(await send({ headers: { ...MCP, "transfer-encoding": "chunked" }, body })).toBe(200);
  });
});

describe("TASK-025 AC-3: nothing runs behind a refusal that closes the connection", () => {
  const second = pipelined("/mcp", rpc("tools/call", { name: "read", arguments: { path: "a.md" } }));
  let ran: number;

  beforeEach(() => {
    ran = 0;
    tools = { ...readTools, read: () => (ran++, done()) };
  });

  it.each([
    ["an over-limit body", pipelined("/mcp", "x".repeat(LIMIT + 1)), "413", "over-limit", "limit"],
    ["an unknown path", pipelined("/other", "{}"), "404", "unknown-path", "unavailable"],
  ])("TASK-025 AC-3: a request pipelined behind %s", async (_, first, status, reason, outcome) => {
    const socket = connect({ path: socketPath, allowHalfOpen: true });
    let received = "";
    socket.on("data", (data) => (received += data.toString("latin1")));
    socket.on("error", () => undefined);
    socket.write(first + second);
    await until(() => accepted[0]?.destroyed === true && socket.readableEnded);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(received.match(/HTTP\/1\.1 \d+/g)).toEqual([`HTTP/1.1 ${status}`]);
    expect(ran).toBe(0);
    expect(audit.records).toStrictEqual([refusal(reason, outcome)]);
    socket.destroy();
  });

  it("TASK-025 AC-3: a request pipelined behind a served one still runs", async () => {
    const socket = connect({ path: socketPath });
    let received = "";
    socket.on("data", (data) => (received += data.toString("latin1")));
    socket.write(pipelined("/mcp", rpc("ping")) + second);
    await until(() => received.match(/HTTP\/1\.1 200/g)?.length === 2);
    expect(ran).toBe(1);
    socket.destroy();
  });
});
