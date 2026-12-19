import { lstat, unlink } from "node:fs/promises";
import type { Server } from "node:http";
import { connect, isIP } from "node:net";
import { isAbsolute } from "node:path";
import type { Config } from "../contracts.js";

export type ListenTarget =
  | { readonly kind: "socket"; readonly path: string; readonly mode: number }
  | { readonly kind: "tcp"; readonly host: string; readonly port: number };

/** What `serve` says of a socket other users may use (W31). */
export const SOCKET_MODE_TOO_OPEN =
  "http.socketMode: gives other users access to the socket, which serve refuses; set 0o600, or 0o660 for a group";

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

/** True for a literal loopback address; host names are not resolved, so never loopback. */
export function isLoopback(host: string): boolean {
  if (isIP(host) === 4) return host.split(".")[0] === "127";
  if (isIP(host) === 6) return host === "::1" || host === "0:0:0:0:0:0:0:1";
  return false;
}

/** Where to listen (R22); throws when the address is not allowed. */
export function listenTarget(config: Pick<Config, "http" | "cloudflare">): ListenTarget {
  const { socket, socketMode, host, port, allowNonLoopback } = config.http;
  if (socket !== undefined) {
    if (host !== undefined || port !== undefined) {
      throw new Error("http: set either socket or host and port, not both");
    }
    if (!isAbsolute(socket)) throw new Error("http.socket must be an absolute path");
    if (!Number.isInteger(socketMode) || socketMode < 0 || socketMode > 0o777) {
      throw new Error("http.socketMode must be a permission mode such as 0o660");
    }
    return { kind: "socket", path: socket, mode: socketMode };
  }
  if (host === undefined || port === undefined) {
    throw new Error("http: set socket, or host and port");
  }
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
 */
export async function listen(server: Server, target: ListenTarget): Promise<void> {
  if (target.kind === "tcp") {
    await listenOn(server, () => server.listen(target.port, target.host));
    return;
  }
  await removeStaleSocket(target.path);
  const previous = process.umask(0o777 & ~target.mode);
  try {
    await listenOn(server, () => server.listen(target.path));
  } finally {
    process.umask(previous);
  }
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
