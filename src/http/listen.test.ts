import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Config } from "../contracts.js";
import { isLoopback, listen, listenTarget, socketModeTooOpen } from "./listen.js";

const cloudflare = { teamDomain: "https://example.cloudflareaccess.com", audience: "aud" };
const http = (o: Partial<Config["http"]>): Config["http"] => ({
  socketMode: 0o660,
  allowNonLoopback: false,
  origins: [],
  paths: ["/mcp"],
  ...o,
});

describe("PRD-001.R22 listen address", () => {
  it("accepts loopback literals only as loopback", () => {
    for (const host of ["127.0.0.1", "127.1.2.3", "::1"]) expect(isLoopback(host)).toBe(true);
    for (const host of ["0.0.0.0", "::", "192.0.2.1", "localhost", "example.com", "::ffff:127.0.0.1"]) {
      expect(isLoopback(host)).toBe(false);
    }
  });

  it("refuses a non-loopback host without the explicit option", () => {
    expect(() => listenTarget({ cloudflare, http: http({ host: "0.0.0.0", port: 8080 }) })).toThrow(
      /loopback/,
    );
  });

  it("refuses a non-loopback host when authentication is not configured", () => {
    expect(() =>
      listenTarget({
        cloudflare: { teamDomain: "", audience: "" },
        http: http({ host: "0.0.0.0", port: 8080, allowNonLoopback: true }),
      }),
    ).toThrow(/loopback/);
  });

  it("allows a non-loopback host with the option and authentication", () => {
    expect(
      listenTarget({ cloudflare, http: http({ host: "0.0.0.0", port: 8080, allowNonLoopback: true }) }),
    ).toEqual({ kind: "tcp", host: "0.0.0.0", port: 8080 });
  });

  it("refuses ambiguous or incomplete addresses", () => {
    expect(() =>
      listenTarget({ cloudflare, http: http({ socket: "/run/x.sock", host: "127.0.0.1", port: 1 }) }),
    ).toThrow();
    expect(() => listenTarget({ cloudflare, http: http({}) })).toThrow();
    expect(() => listenTarget({ cloudflare, http: http({ socket: "relative.sock" }) })).toThrow();
    expect(() => listenTarget({ cloudflare, http: http({ socket: "/x.sock", socketMode: 0o1777 }) })).toThrow();
    expect(() => listenTarget({ cloudflare, http: http({ host: "127.0.0.1", port: 70000 }) })).toThrow();
  });
});

describe("PRD-001.R22 Unix socket", () => {
  let dir: string;
  let servers: Server[];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "gvm-"));
    servers = [];
  });
  afterEach(async () => {
    for (const s of servers) await new Promise((r) => s.close(r));
    rmSync(dir, { recursive: true, force: true });
  });

  const start = async (path: string, mode = 0o600) => {
    const server = createServer();
    await listen(server, { kind: "socket", path, mode });
    servers.push(server);
    return server;
  };

  it("chmods the socket to the configured mode", async () => {
    const path = join(dir, "a.sock");
    await start(path, 0o660);
    expect(statSync(path).mode & 0o777).toBe(0o660);
  });

  it("replaces a stale socket", async () => {
    const path = join(dir, "a.sock");
    // A killed process leaves its socket file behind with nothing listening.
    const child = spawn(process.execPath, [
      "-e",
      "require('node:net').createServer().listen(process.argv[1], () => console.log('up'))",
      path,
    ]);
    await new Promise((resolve) => child.stdout.once("data", resolve));
    child.kill("SIGKILL");
    await new Promise((resolve) => child.once("exit", resolve));
    expect(statSync(path).isSocket()).toBe(true);
    await start(path);
    expect(statSync(path).isSocket()).toBe(true);
  });

  it("refuses to replace a file that is not a socket", async () => {
    const path = join(dir, "a.sock");
    writeFileSync(path, "keep");
    await expect(start(path)).rejects.toThrow(/not a socket/);
  });

  it("refuses to steal a socket that is in use", async () => {
    const path = join(dir, "a.sock");
    await start(path);
    await expect(start(path)).rejects.toThrow(/in use/);
  });
});

describe("TASK-006 AC-5 (PRD-001.R9, W31): the socket mode bound", () => {
  it.each([0o600, 0o660, 0o640, 0o700, 0o000].map((m) => [m.toString(8), m] as const))("TASK-006 AC-5: socket mode %s has no bit for other and is allowed", (_octal, socketMode) => {
    expect(socketModeTooOpen({ socket: "/run/x.sock", socketMode })).toBe(false);
  });

  it.each([0o604, 0o666, 0o601, 0o602, 0o607, 0o777].map((m) => [m.toString(8), m] as const))("TASK-006 AC-5: socket mode %s gives other users a bit and is too open", (_octal, socketMode) => {
    expect(socketModeTooOpen({ socket: "/run/x.sock", socketMode })).toBe(true);
  });

  it("TASK-006 AC-5: a TCP listener has no socket mode to judge", () => {
    expect(socketModeTooOpen({ socketMode: 0o666 })).toBe(false);
  });

  it("TASK-006 AC-5: listenTarget keeps only the address checks, so an older wide mode still parses", () => {
    expect(listenTarget({ cloudflare, http: http({ socket: "/x.sock", socketMode: 0o666 }) })).toEqual({ kind: "socket", path: "/x.sock", mode: 0o666 });
    expect(() => listenTarget({ cloudflare, http: http({ socket: "/x.sock", socketMode: 0o1000 }) })).toThrow("permission mode");
  });
});

describe("TASK-017 AC-2 (PRD-001.R22): the socket is created at its mode", () => {
  let dir: string;
  const servers: Server[] = [];
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "gvm-"));
  });
  afterEach(async () => {
    for (const s of servers.splice(0)) await new Promise((r) => s.close(r));
    rmSync(dir, { recursive: true, force: true });
  });

  it("TASK-017 AC-2: listen.ts makes no path call after the bind: its whole import list is fixed, with no dynamic import, require or builtin lookup", () => {
    const code = readFileSync(new URL("./listen.ts", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//gu, "").replace(/^\s*\/\/.*$/gmu, "");
    expect(code).not.toMatch(/chmod/iu);
    expect(code).not.toMatch(/child_process|\bspawn|\bexec|\bimport\s*\(|\brequire\b|getBuiltinModule|\bprocess\s*\[/u);
    const imports = [...code.matchAll(/\bimport\b([^;]*?)\bfrom\s*(["'])([^"']*)\2/gu)].map((m) => `${(m[1] ?? "").replace(/\s+/gu, " ").trim()} from ${m[3] ?? ""}`);
    expect(imports).toEqual([
      "{ lstat, unlink } from node:fs/promises",
      "type { Server } from node:http",
      "{ connect, isIP } from node:net",
      "{ isAbsolute } from node:path",
      "type { Config } from ../contracts.js",
    ]);
    expect(code.match(/\bimport\b/gu)).toHaveLength(imports.length);
  });

  it.each([0o600, 0o660, 0o640, 0o700])("TASK-017 AC-2: mode %o is the mode right after the bind", async (mode) => {
    const path = join(dir, "a.sock");
    const server = createServer();
    await listen(server, { kind: "socket", path, mode });
    servers.push(server);
    expect(statSync(path).mode & 0o777).toBe(mode);
  });

  it("TASK-017 AC-2: the umask is restored after the bind, also when the bind fails", async () => {
    const before = process.umask(0o022);
    process.umask(before);
    const server = createServer();
    await listen(server, { kind: "socket", path: join(dir, "a.sock"), mode: 0o660 });
    servers.push(server);
    expect(process.umask(before)).toBe(before);
    const failing = createServer();
    await expect(listen(failing, { kind: "socket", path: join(dir, "missing", "a.sock"), mode: 0o660 })).rejects.toThrow();
    expect(process.umask(before)).toBe(before);
  });
});
