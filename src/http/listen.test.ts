import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Config } from "../contracts.js";
import { isLoopback, listen, listenTarget } from "./listen.js";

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
