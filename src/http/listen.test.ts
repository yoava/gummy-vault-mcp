import { spawn } from "node:child_process";
import { chmodSync, chownSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { lstat } from "node:fs/promises";
import { createServer, request, type Server } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Config } from "../contracts.js";
import {
  type GroupStat,
  isLoopback,
  listen,
  listenTarget,
  SOCKET_GROUP_REQUIRED,
  SOCKET_GROUP_WITHOUT_SOCKET,
  type SocketHost,
  socketGroupProblem,
  socketGroupRequired,
  socketModeTooOpen,
} from "./listen.js";
import { gidMadeIn } from "./testing.js";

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

  it("creates the socket with the configured mode", async () => {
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

  it("TASK-017 AC-2: listen.ts cannot chmod, and after the bind only lstat-s the socket or removes it: its whole import list is fixed, with no dynamic import, require or builtin lookup", () => {
    const code = readFileSync(new URL("./listen.ts", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//gu, "").replace(/^\s*\/\/.*$/gmu, "");
    expect(code).not.toMatch(/chmod/iu);
    expect(code).not.toMatch(/child_process|\bspawn|\bexec|\bimport\s*\(|\brequire\b|getBuiltinModule|\bprocess\s*\[/u);
    const imports = [...code.matchAll(/\bimport\b([^;]*?)\bfrom\s*(["'])([^"']*)\2/gu)].map((m) => `${(m[1] ?? "").replace(/\s+/gu, " ").trim()} from ${m[3] ?? ""}`);
    expect(imports).toEqual([
      "{ lstat, unlink } from node:fs/promises",
      "type { Server } from node:http",
      "{ connect, isIP } from node:net",
      "{ dirname, isAbsolute } from node:path",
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

describe("TASK-021 AC-1, AC-2 (PRD-001.R22, W93): the socket group rule", () => {
  it.each([0o660, 0o640, 0o610, 0o620, 0o670, 0o060].map((m) => [m.toString(8), m] as const))("TASK-021 AC-2: socket mode %s gives the group a bit, so a missing socketGroup is a problem", (_octal, socketMode) => {
    expect(socketGroupRequired({ socket: "/run/x.sock", socketMode })).toBe(true);
    expect(socketGroupRequired({ socket: "/run/x.sock", socketMode, socketGroup: "mcp" })).toBe(false);
    expect(socketGroupRequired({ socket: "/run/x.sock", socketMode, socketGroup: 0 })).toBe(false);
  });

  it("TASK-021 AC-2: the refusal names the key and both fixes", () => {
    expect(SOCKET_GROUP_REQUIRED).toMatch(/^http\.socketGroup: required/u);
    expect(SOCKET_GROUP_REQUIRED).toContain("set socketGroup to the group that may connect");
    expect(SOCKET_GROUP_REQUIRED).toContain("or set socketMode 0o600");
  });

  it.each([0o600, 0o700, 0o400, 0o000].map((m) => [m.toString(8), m] as const))("TASK-021 AC-5: socket mode %s gives the group nothing, so the key may be left out", (_octal, socketMode) => {
    expect(socketGroupRequired({ socket: "/run/x.sock", socketMode })).toBe(false);
  });

  it("TASK-021 AC-5: a TCP listener needs no socket group", () => {
    expect(socketGroupRequired({ socketMode: 0o660 })).toBe(false);
    expect(listenTarget({ cloudflare, http: http({ host: "127.0.0.1", port: 8080 }) })).toEqual({ kind: "tcp", host: "127.0.0.1", port: 8080 });
  });

  it("TASK-021 AC-1: socketGroup with TCP listening is an error", () => {
    for (const socketGroup of ["mcp", 989]) {
      expect(() => listenTarget({ cloudflare, http: http({ host: "127.0.0.1", port: 8080, socketGroup }) })).toThrow(SOCKET_GROUP_WITHOUT_SOCKET);
    }
  });

  it("TASK-021 AC-1: the socket target carries the group as configured and its gid, unresolved until a load", () => {
    expect(listenTarget({ cloudflare, http: http({ socket: "/x.sock", socketGroup: "mcp" }) })).toEqual({
      kind: "socket",
      path: "/x.sock",
      mode: 0o660,
      group: { configured: "mcp", gid: undefined },
    });
    expect(listenTarget({ cloudflare, http: http({ socket: "/x.sock", socketMode: 0o600, socketGroup: 989, socketGid: 989 }) })).toEqual({
      kind: "socket",
      path: "/x.sock",
      mode: 0o600,
      group: { configured: 989, gid: 989 },
    });
  });
});

describe("TASK-021 AC-3 (PRD-001.R22, W93): the socket's group is predicted, then checked", () => {
  const FOLDER = "/run/mcp";
  const PATH = `${FOLDER}/mcp.sock`;
  const folderHost = (mode: number, gid: number, egid: number | undefined, directory = true): SocketHost => ({
    lstat: (path) => {
      if (path !== FOLDER) throw new Error(`unexpected lstat of ${path}`);
      return Promise.resolve({ gid, mode, isDirectory: () => directory, isSocket: () => false });
    },
    egid: () => egid,
  });

  it("TASK-021 AC-3: a setgid folder gives the socket its own group, whatever the server's group", async () => {
    expect(await socketGroupProblem(PATH, { configured: "mcp", gid: 989 }, folderHost(0o42750, 989, 100))).toBeUndefined();
    expect(await socketGroupProblem(PATH, { configured: "mcp", gid: 989 }, folderHost(0o42750, 100, 989))).toBe(
      `http.socketGroup: the socket would get group gid 100 (the group of its setgid folder ${FOLDER}), not mcp (gid 989); give the socket's folder that group and the setgid bit (mode 2750), or run the server with that group`,
    );
  });

  it("TASK-021 AC-3: a folder that is not setgid gives the socket the server's effective group, whatever the folder's", async () => {
    expect(await socketGroupProblem(PATH, { configured: 989, gid: 989 }, folderHost(0o40750, 100, 989))).toBeUndefined();
    expect(await socketGroupProblem(PATH, { configured: 989, gid: 989 }, folderHost(0o40750, 989, 100))).toBe(
      `http.socketGroup: the socket would get group gid 100 (the server's group, as its folder ${FOLDER} is not setgid), not gid 989; give the socket's folder that group and the setgid bit (mode 2750), or run the server with that group`,
    );
  });

  it("TASK-021 AC-3: a group never resolved, an unknown effective group and a folder that is not one are refused", async () => {
    expect(await socketGroupProblem(PATH, { configured: "mcp", gid: undefined }, folderHost(0o42750, 989, 989))).toMatch(/^http\.socketGroup: mcp was not resolved to a gid/u);
    expect(await socketGroupProblem(PATH, { configured: "mcp", gid: 989 }, folderHost(0o40750, 989, undefined))).toContain("would get group unknown");
    expect(await socketGroupProblem(PATH, { configured: "mcp", gid: 989 }, folderHost(0o120777, 989, 989, false))).toBe(`http.socket: ${FOLDER} is not a folder`);
  });

  describe("at the bind", () => {
    let dir: string;
    let made: number;
    const servers: Server[] = [];
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), "gvm-group-"));
      made = gidMadeIn(dir);
    });
    afterEach(async () => {
      for (const s of servers.splice(0)) await new Promise((r) => s.close(r));
      rmSync(dir, { recursive: true, force: true });
    });

    /** The real folder and socket, with the server's group set so the prediction is what this host's kernel does. */
    const real = (egid: number): SocketHost => ({ lstat: async (path): Promise<GroupStat> => {
      const info = await lstat(path);
      return path === dir ? { gid: info.gid, mode: info.mode & ~0o2000, isDirectory: () => info.isDirectory(), isSocket: () => false } : info;
    }, egid: () => egid });

    const get = (path: string): Promise<number> =>
      new Promise((resolve, reject) => {
        request({ socketPath: path, path: "/" }, (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        }).on("error", reject).end();
      });

    it("TASK-021 AC-3: a socket that gets the configured group is bound and serves", async () => {
      const path = join(dir, "a.sock");
      const server = createServer((_req, res) => res.writeHead(204).end());
      const before = server.listenerCount("connection");
      await listen(server, { kind: "socket", path, mode: 0o660, group: { configured: made, gid: made } }, real(made));
      servers.push(server);
      expect(statSync(path).gid).toBe(made);
      expect(statSync(path).mode & 0o777).toBe(0o660);
      expect(server.listenerCount("connection")).toBe(before);
      expect(await get(path)).toBe(204);
    });

    it("TASK-021 AC-3 (review M1): a refused verification leaves no connection listener, so the same server serves on a retry", async () => {
      const path = join(dir, "a.sock");
      const server = createServer((_req, res) => res.writeHead(204).end());
      const before = server.listenerCount("connection");
      const target = { kind: "socket", path, mode: 0o660, group: { configured: made, gid: made } } as const;
      const wrong: SocketHost = {
        lstat: async (at): Promise<GroupStat> => (at === path ? { gid: made + 1, mode: 0o140660, isDirectory: () => false, isSocket: () => true } : await real(made).lstat(at)),
        egid: () => made,
      };
      await expect(listen(server, target, wrong)).rejects.toThrow("http.socketGroup: the socket got group gid");
      expect(server.listening).toBe(false);
      expect(server.listenerCount("connection")).toBe(before);
      await listen(server, target, real(made));
      servers.push(server);
      expect(await get(path)).toBe(204);
    });

    it("TASK-021 AC-3 (review M1): a failed bind leaves no connection listener, so the same server serves on a retry", async () => {
      const path = join(dir, "a.sock");
      const server = createServer((_req, res) => res.writeHead(204).end());
      const before = server.listenerCount("connection");
      // A path longer than a socket address holds: the bind fails after the listener is installed.
      const tooLong = join(dir, `${"a".repeat(200)}.sock`);
      await expect(listen(server, { kind: "socket", path: tooLong, mode: 0o660, group: { configured: made, gid: made } }, real(made))).rejects.toThrow();
      expect(server.listening).toBe(false);
      expect(server.listenerCount("connection")).toBe(before);
      await listen(server, { kind: "socket", path, mode: 0o660, group: { configured: made, gid: made } }, real(made));
      servers.push(server);
      expect(await get(path)).toBe(204);
    });

    it("TASK-021 AC-3: a predicted mismatch refuses before the socket exists, naming both groups, and leaves a stale socket alone", async () => {
      const path = join(dir, "a.sock");
      const server = createServer();
      const target = { kind: "socket", path, mode: 0o660, group: { configured: "mcp", gid: made + 1 } } as const;
      await expect(listen(server, target, real(made))).rejects.toThrow(
        `http.socketGroup: the socket would get group gid ${String(made)} (the server's group, as its folder ${dir} is not setgid), not mcp (gid ${String(made + 1)})`,
      );
      expect(existsSync(path)).toBe(false);
      expect(server.listening).toBe(false);
      writeFileSync(path, "keep");
      await expect(listen(server, target, real(made))).rejects.toThrow("http.socketGroup:");
      expect(readFileSync(path, "utf8")).toBe("keep");
    });

    it("TASK-021 AC-3: an unresolved group refuses before the socket exists", async () => {
      const path = join(dir, "a.sock");
      const server = createServer();
      await expect(listen(server, { kind: "socket", path, mode: 0o660, group: { configured: "mcp", gid: undefined } }, real(made))).rejects.toThrow("was not resolved to a gid");
      expect(existsSync(path)).toBe(false);
    });

    it("TASK-021 AC-3: a socket that got another group than predicted is closed and removed, naming both groups, and served nobody meanwhile", async () => {
      const path = join(dir, "a.sock");
      let served = 0;
      const server = createServer((_req, res) => {
        served += 1;
        res.writeHead(204).end();
      });
      const during: string[] = [];
      // The kernel disagrees with the prediction (a mount that assigns groups its own way): the socket reads as another group.
      const host: SocketHost = {
        lstat: async (target) => {
          if (target !== path) return real(made).lstat(target);
          expect(statSync(path).isSocket()).toBe(true);
          during.push(await new Promise<string>((resolve) => {
            const client = connect(path, () => client.write("GET / HTTP/1.1\r\nHost: x\r\n\r\n"));
            let got = "";
            client.on("data", (chunk: Buffer) => (got += chunk.toString("latin1")));
            client.on("error", () => undefined);
            client.on("close", () => {
              resolve(got);
            });
          }));
          return { gid: made + 7, mode: 0o140660, isDirectory: () => false, isSocket: () => true };
        },
        egid: () => made,
      };
      await expect(listen(server, { kind: "socket", path, mode: 0o660, group: { configured: "mcp", gid: made } }, host)).rejects.toThrow(
        `http.socketGroup: the socket got group gid ${String(made + 7)}, not mcp (gid ${String(made)}); give the socket's folder that group and the setgid bit (mode 2750), or run the server with that group; nothing is left at its path`,
      );
      expect(during).toEqual([""]);
      expect(served).toBe(0);
      expect(existsSync(path)).toBe(false);
      expect(server.listening).toBe(false);
    });

    it("TASK-021 AC-3: a socket whose group cannot be read after the bind is closed and removed", async () => {
      const path = join(dir, "a.sock");
      const server = createServer();
      const host: SocketHost = { lstat: (target) => (target === path ? Promise.reject(new Error("EIO")) : real(made).lstat(target)), egid: () => made };
      await expect(listen(server, { kind: "socket", path, mode: 0o660, group: { configured: made, gid: made } }, host)).rejects.toThrow("EIO");
      expect(existsSync(path)).toBe(false);
      expect(server.listening).toBe(false);
    });

    it("TASK-033: a socket that got a wider mode than asked, with or without a group, is closed and removed", async () => {
      const path = join(dir, "a.sock");
      // A file system that ignores the umask (9p, CIFS, some FUSE) creates the socket readable and writable by all.
      const wide = (gid: number): SocketHost => ({
        lstat: async (at): Promise<GroupStat> => (at === path ? { gid, mode: 0o140666, isDirectory: () => false, isSocket: () => true } : await real(made).lstat(at)),
        egid: () => made,
      });
      for (const target of [
        { kind: "socket", path, mode: 0o600 },
        { kind: "socket", path, mode: 0o660, group: { configured: made, gid: made } },
      ] as const) {
        const server = createServer();
        const before = server.listenerCount("connection");
        await expect(listen(server, target, wide(made))).rejects.toThrow(`http.socketMode: the socket got mode 666, not ${target.mode.toString(8)}; a default ACL on its folder`);
        expect(existsSync(path)).toBe(false);
        expect(server.listening).toBe(false);
        expect(server.listenerCount("connection")).toBe(before);
      }
    });

    /** Answers the first lstat of `path` with `act`'s result, after `act` changed the folder as a process of the server's own user could. */
    const once = (path: string, act: () => GroupStat | Promise<GroupStat>): SocketHost => {
      let acted = false;
      return {
        lstat: async (target) => {
          if (target !== path || acted) return real(made).lstat(target);
          acted = true;
          return act();
        },
        egid: () => made,
      };
    };

    it("TASK-021 AC-3 (review L2): a path that is no longer a socket after the bind is refused though its group is right; nothing is left at its path and nobody is served", async () => {
      const path = join(dir, "a.sock");
      const moved = join(dir, "moved.sock");
      let served = 0;
      const server = createServer((_req, res) => {
        served += 1;
        res.writeHead(204).end();
      });
      const host = once(path, () => {
        renameSync(path, moved);
        writeFileSync(path, "not a socket");
        return lstat(path);
      });
      await expect(listen(server, { kind: "socket", path, mode: 0o660, group: { configured: made, gid: made } }, host)).rejects.toThrow(
        `http.socket: ${path} was replaced after the bind and is not a socket; nothing is left at its path`,
      );
      expect(server.listening).toBe(false);
      expect(served).toBe(0);
      await expect(get(moved)).rejects.toThrow();
    });

    // listen.ts unlinks only a socket; the file swapped in still goes when the server closes, as Node's listener unlinks its path.
    it("TASK-021 AC-3 (review L3): after a mismatch with a file swapped in at the path, the refusal stays and says what is left there", async () => {
      const path = join(dir, "a.sock");
      const server = createServer();
      const host = once(path, () => {
        renameSync(path, join(dir, "moved.sock"));
        writeFileSync(path, "precious");
        return { gid: made + 7, mode: 0o140660, isDirectory: () => false, isSocket: () => true };
      });
      await expect(listen(server, { kind: "socket", path, mode: 0o660, group: { configured: "mcp", gid: made } }, host)).rejects.toThrow(
        "or run the server with that group; nothing is left at its path",
      );
      expect(server.listening).toBe(false);
      expect(existsSync(path)).toBe(false);
      expect(lstatSync(join(dir, "moved.sock")).isSocket()).toBe(true);
    });

    it("TASK-021 AC-3 (review L3): a folder swapped in at the path is neither served nor removed, and the refusal says a file is there", async () => {
      const path = join(dir, "a.sock");
      const server = createServer();
      const host = once(path, () => {
        renameSync(path, join(dir, "moved.sock"));
        mkdirSync(path);
        return lstat(path);
      });
      await expect(listen(server, { kind: "socket", path, mode: 0o660, group: { configured: made, gid: made } }, host)).rejects.toThrow(
        `http.socket: ${path} was replaced after the bind and is not a socket; a file that is not the socket is at its path`,
      );
      expect(server.listening).toBe(false);
      expect(lstatSync(path).isDirectory()).toBe(true);
    });

    it.skipIf(process.getuid?.() === 0)("TASK-021 AC-3 (review L4): a socket that cannot be removed is said to be left, with the error code, and the refusal stays", async () => {
      const path = join(dir, "a.sock");
      const server = createServer();
      const host = once(path, () => {
        chmodSync(dir, 0o500);
        return { gid: made + 7, mode: 0o140660, isDirectory: () => false, isSocket: () => true };
      });
      try {
        await expect(listen(server, { kind: "socket", path, mode: 0o660, group: { configured: "mcp", gid: made } }, host)).rejects.toThrow(
          /^http\.socketGroup: the socket got group gid \d+, not mcp \(gid \d+\); .*; the socket could not be removed: (?:EACCES|EPERM)$/u,
        );
        expect(server.listening).toBe(false);
      } finally {
        chmodSync(dir, 0o700);
      }
    });

    it("TASK-021 AC-5: without a group no group is looked up, for a 0o600 socket and for TCP; the bound socket's mode is still read (TASK-033)", async () => {
      const never: SocketHost = {
        lstat: (at) => (at === join(dir, "a.sock") ? lstat(at) : Promise.reject(new Error("the group checks ran"))),
        egid: () => {
          throw new Error("the group checks ran");
        },
      };
      const path = join(dir, "a.sock");
      const server = createServer((_req, res) => res.writeHead(204).end());
      const before = server.listenerCount("connection");
      await listen(server, { kind: "socket", path, mode: 0o600 }, never);
      servers.push(server);
      expect(statSync(path).mode & 0o777).toBe(0o600);
      expect(server.listenerCount("connection")).toBe(before);
      expect(await get(path)).toBe(204);
      const tcp = createServer();
      await listen(tcp, { kind: "tcp", host: "127.0.0.1", port: 0 }, never);
      servers.push(tcp);
      expect(tcp.listening).toBe(true);
    });

    // A real setgid folder with a group other than the server's: only Linux gives a new file the server's group otherwise.
    const other = process.getgroups?.().find((gid) => gid !== process.getegid?.());
    it.skipIf(process.platform !== "linux" || other === undefined)("TASK-021 AC-3: on a real setgid folder of a supplementary group the socket gets that group; without setgid it is refused", async () => {
      const group = other ?? 0;
      const egid = process.getegid?.() ?? 0;
      const setgid = join(dir, "setgid");
      mkdirSync(setgid, { mode: 0o700 });
      chownSync(setgid, -1, group);
      chmodSync(setgid, 0o2750);
      const server = createServer();
      await listen(server, { kind: "socket", path: join(setgid, "a.sock"), mode: 0o660, group: { configured: group, gid: group } });
      servers.push(server);
      expect(statSync(join(setgid, "a.sock")).gid).toBe(group);
      const refusedThere = createServer();
      await expect(listen(refusedThere, { kind: "socket", path: join(setgid, "b.sock"), mode: 0o660, group: { configured: egid, gid: egid } })).rejects.toThrow(
        `would get group gid ${String(group)} (the group of its setgid folder ${setgid}), not gid ${String(egid)}`,
      );
      const plain = join(dir, "plain");
      mkdirSync(plain, { mode: 0o700 });
      chownSync(plain, -1, group);
      chmodSync(plain, 0o750);
      const refused = createServer();
      await expect(listen(refused, { kind: "socket", path: join(plain, "a.sock"), mode: 0o660, group: { configured: group, gid: group } })).rejects.toThrow(
        `would get group gid ${String(egid)} (the server's group, as its folder ${plain} is not setgid), not gid ${String(group)}`,
      );
      expect(existsSync(join(plain, "a.sock"))).toBe(false);
      const ours = createServer();
      await listen(ours, { kind: "socket", path: join(plain, "a.sock"), mode: 0o660, group: { configured: egid, gid: egid } });
      servers.push(ours);
      expect(statSync(join(plain, "a.sock")).gid).toBe(egid);
    });
  });
});
