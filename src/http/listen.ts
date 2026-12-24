import { lstat, unlink } from "node:fs/promises";
import type { Server } from "node:http";
import { connect, isIP } from "node:net";
import { dirname, isAbsolute } from "node:path";
import type { Config } from "../contracts.js";

/** The group a socket must get (W93): as configured, and its gid once a load resolved it. */
export interface SocketGroup {
  readonly configured: string | number;
  readonly gid: number | undefined;
}

export type ListenTarget =
  | { readonly kind: "socket"; readonly path: string; readonly mode: number; readonly group?: SocketGroup }
  | { readonly kind: "tcp"; readonly host: string; readonly port: number };

/** What `serve` says of a socket other users may use (W31). */
export const SOCKET_MODE_TOO_OPEN =
  "http.socketMode: gives other users access to the socket, which serve refuses; set 0o600, or 0o660 with http.socketGroup for a group";

/** Mode bits for other users: any of them lets every local user connect to the socket. */
const OTHER_BITS = 0o007;

/**
 * True when the configured Unix socket would give other users any access
 * (W31); a group socket such as 0o660 stays allowed. The one decision on
 * the socket mode: a load and a start refuse it, `diff` and
 * `migrate-config` warn.
 */
export function socketModeTooOpen(http: Pick<Config["http"], "socket" | "socketMode">): boolean {
  return http.socket !== undefined && (http.socketMode & OTHER_BITS) !== 0;
}

/** What a load and a start say of a group socket whose group nothing names (W93). */
export const SOCKET_GROUP_REQUIRED =
  "http.socketGroup: required when http.socketMode gives the group access, so the start can check which group gets it; set socketGroup to the group that may connect (a name or a gid), or set socketMode 0o600";

/** What a load and a start say of a socket group when the server listens on a host and port. */
export const SOCKET_GROUP_WITHOUT_SOCKET = "http.socketGroup: applies only to http.socket; remove it, or listen on a socket";

/** Mode bits for the group: any of them, with the folder's access, may let a member of the socket's group connect. */
const GROUP_BITS = 0o070;
const SETGID = 0o2000;
const GROUP_FIX = "give the socket's folder that group and the setgid bit (mode 2750), or run the server with that group";

/**
 * True when the configured Unix socket gives its group any access and no
 * `http.socketGroup` says which group that must be (W93). The one decision
 * on the missing key: a load and a start refuse it, `diff` and
 * `migrate-config` warn.
 */
export function socketGroupRequired(http: Pick<Config["http"], "socket" | "socketMode" | "socketGroup">): boolean {
  return http.socket !== undefined && (http.socketMode & GROUP_BITS) !== 0 && http.socketGroup === undefined;
}

/** What the group checks read of a folder or socket, without following a link. */
export interface GroupStat {
  readonly gid: number;
  readonly mode: number;
  isDirectory(): boolean;
  isSocket(): boolean;
}

/** The host as the group checks see it; injectable so a test can be another group or folder. */
export interface SocketHost {
  lstat(path: string): Promise<GroupStat>;
  /** The process's effective gid, the group of a file made in a folder that is not setgid. */
  egid(): number | undefined;
}

const HOST: SocketHost = { lstat, egid: () => process.getegid?.() };

function groupLabel(group: SocketGroup): string {
  if (typeof group.configured === "number") return `gid ${String(group.configured)}`;
  return group.gid === undefined ? group.configured : `${group.configured} (gid ${String(group.gid)})`;
}

/**
 * Why a socket bound at `path` now would not get `group` (W93), or
 * undefined: the kernel gives a new file its folder's group when the folder
 * is setgid, and the process's effective group otherwise. A load and the
 * start, right before the bind, both ask; a mount that assigns groups
 * otherwise is caught after the bind.
 */
export async function socketGroupProblem(path: string, group: SocketGroup, host: SocketHost = HOST): Promise<string | undefined> {
  if (group.gid === undefined) return `http.socketGroup: ${groupLabel(group)} was not resolved to a gid; load the configuration to start`;
  const folder = dirname(path);
  const info = await host.lstat(folder);
  if (!info.isDirectory()) return `http.socket: ${folder} is not a folder`;
  const setgid = (info.mode & SETGID) !== 0;
  const actual = setgid ? info.gid : host.egid();
  if (actual === group.gid) return undefined;
  const source = setgid ? `the group of its setgid folder ${folder}` : `the server's group, as its folder ${folder} is not setgid`;
  return `http.socketGroup: the socket would get group ${actual === undefined ? "unknown" : `gid ${String(actual)}`} (${source}), not ${groupLabel(group)}; ${GROUP_FIX}`;
}

/** True for a literal loopback address; host names are not resolved, so never loopback. */
export function isLoopback(host: string): boolean {
  if (isIP(host) === 4) return host.split(".")[0] === "127";
  if (isIP(host) === 6) return host === "::1" || host === "0:0:0:0:0:0:0:1";
  return false;
}

/** Where to listen (R22); throws when the address is not allowed. */
export function listenTarget(config: Pick<Config, "http" | "cloudflare">): ListenTarget {
  const { socket, socketMode, socketGroup, socketGid, host, port, allowNonLoopback } = config.http;
  if (socket !== undefined) {
    if (host !== undefined || port !== undefined) {
      throw new Error("http: set either socket or host and port, not both");
    }
    if (!isAbsolute(socket)) throw new Error("http.socket must be an absolute path");
    if (!Number.isInteger(socketMode) || socketMode < 0 || socketMode > 0o777) {
      throw new Error("http.socketMode must be a permission mode such as 0o660");
    }
    if (socketGroup === undefined) return { kind: "socket", path: socket, mode: socketMode };
    return { kind: "socket", path: socket, mode: socketMode, group: { configured: socketGroup, gid: socketGid } };
  }
  if (host === undefined || port === undefined) {
    throw new Error("http: set socket, or host and port");
  }
  if (socketGroup !== undefined) throw new Error(SOCKET_GROUP_WITHOUT_SOCKET);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error("http.port must be an integer from 0 to 65535");
  }
  if (!isLoopback(host)) {
    const authConfigured =
      config.cloudflare.teamDomain !== "" && config.cloudflare.audience !== "";
    if (!allowNonLoopback || !authConfigured) {
      throw new Error(
        "http.host is not a loopback address; set http.allowNonLoopback and configure cloudflare to allow it",
      );
    }
  }
  return { kind: "tcp", host, port };
}

/**
 * Starts `server` on `target`; a socket is replaced only if stale and is
 * created at its mode: the umask removes every bit the mode lacks for the
 * bind only, so no chmod follows and the socket is never wider. While the
 * umask is set, a file another call creates concurrently can gain group bits
 * the ambient umask would have removed, never other bits (a mode with other
 * bits is refused at load); the start path creates no file concurrently.
 *
 * A socket with a `group` (W93) is bound only when it would get that group,
 * and is kept only when the path still names a socket with that group:
 * otherwise the server is closed and the path removed if it is a socket.
 * Until that is known every connection is dropped unread. Node gives no
 * descriptor of the listening socket to stat, so the path is what is read.
 */
export async function listen(server: Server, target: ListenTarget, host: SocketHost = HOST): Promise<void> {
  if (target.kind === "tcp") {
    await listenOn(server, () => server.listen(target.port, target.host));
    return;
  }
  const { group } = target;
  if (group !== undefined) {
    const problem = await socketGroupProblem(target.path, group, host);
    if (problem !== undefined) throw new Error(problem);
  }
  await removeStaleSocket(target.path);
  const drop = (connection: { destroy(): void }): void => {
    connection.destroy();
  };
  // Until the bound socket's mode and group are verified, a connection is dropped.
  server.on("connection", drop);
  const previous = process.umask(0o777 & ~target.mode);
  try {
    await listenOn(server, () => server.listen(target.path));
  } catch (error) {
    // A failed bind leaves no listener on a server the caller may reuse.
    server.off("connection", drop);
    throw error;
  } finally {
    process.umask(previous);
  }
  const problem = await boundProblem(target.path, target.mode, group, host);
  if (problem === undefined) {
    server.off("connection", drop);
    return;
  }
  const failure = await removeBound(target.path);
  await new Promise<void>((resolve) => {
    server.close(() => {
      resolve();
    });
  });
  // Only now: until the server is closed, a connection must still be dropped.
  server.off("connection", drop);
  throw new Error(`${problem}; ${await leftover(target.path, failure)}`);
}

/**
 * Why the socket just bound at `path` may not serve (W93), or undefined: the
 * path must still be a socket, with the asked mode (a file system may ignore
 * the umask, and a default ACL overrides it, TASK-033) and the group's gid.
 */
async function boundProblem(path: string, mode: number, group: SocketGroup | undefined, host: SocketHost): Promise<string | undefined> {
  let made: GroupStat;
  try {
    made = await host.lstat(path);
  } catch (error) {
    return `http.socket: cannot read the socket's mode and group after the bind (${error instanceof Error ? error.message : "lstat failed"})`;
  }
  if (!made.isSocket()) return `http.socket: ${path} was replaced after the bind and is not a socket`;
  if ((made.mode & 0o777) !== mode) {
    return `http.socketMode: the socket got mode ${(made.mode & 0o777).toString(8)}, not ${mode.toString(8)}; a default ACL on its folder, or a file system that ignores the umask, set it; remove that default ACL or put the socket on a local file system`;
  }
  if (group === undefined || made.gid === group.gid) return undefined;
  return `http.socketGroup: the socket got group gid ${String(made.gid)}, not ${groupLabel(group)}; ${GROUP_FIX}`;
}

/**
 * Removes the refused socket, only while the path is a socket; returns the
 * error code when that failed. Closing the server afterward unlinks the path
 * once more whatever it names: Node's listener does that and offers no way
 * to keep it from doing so.
 */
async function removeBound(path: string): Promise<string | undefined> {
  try {
    if ((await lstat(path)).isSocket()) await unlink(path);
    return undefined;
  } catch (error) {
    if (isCode(error, "ENOENT")) return undefined;
    return error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : "unknown error";
  }
}

/** What is at the refused socket's path once the server is closed, for the refusal. */
async function leftover(path: string, failure: string | undefined): Promise<string> {
  let left: boolean;
  try {
    left = (await lstat(path)).isSocket();
  } catch (error) {
    if (isCode(error, "ENOENT")) return "nothing is left at its path";
    return `its path could not be read (${failure ?? "lstat failed"}); remove a socket left there`;
  }
  if (left) return `the socket could not be removed: ${failure ?? "unknown error"}`;
  return "a file that is not the socket is at its path";
}

function listenOn(server: Server, start: () => void): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error) => {
      reject(error);
    };
    server.once("error", onError);
    server.once("listening", () => {
      server.off("error", onError);
      resolve();
    });
    start();
  });
}

async function removeStaleSocket(path: string): Promise<void> {
  let isSocket: boolean;
  try {
    isSocket = (await lstat(path)).isSocket();
  } catch (error) {
    if (isCode(error, "ENOENT")) return;
    throw error;
  }
  if (!isSocket) throw new Error("http.socket exists and is not a socket; refusing to replace it");
  if (await socketAnswers(path)) throw new Error("http.socket is in use by another process");
  await unlink(path);
}

function socketAnswers(path: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const probe = connect(path);
    probe.once("connect", () => {
      probe.destroy();
      resolve(true);
    });
    probe.once("error", (error) => {
      // Only a refused connection proves nothing listens; anything else is not stale.
      if (isCode(error, "ECONNREFUSED")) resolve(false);
      else reject(error);
    });
  });
}

function isCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}
