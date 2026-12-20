/** Test support: one MCP JSON-RPC request over a Unix socket, and the group a new file gets. Not used by the server. */
import { rmSync, statSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";

/** The gid the kernel gives a file made in `dir` now: the group a socket bound there gets. */
export function gidMadeIn(dir: string): number {
  const probe = join(dir, `.gid-probe-${String(process.pid)}`);
  writeFileSync(probe, "", { mode: 0o600 });
  try {
    return statSync(probe).gid;
  } finally {
    rmSync(probe);
  }
}

export async function postMcp(
  socket: string,
  token: string,
  message: { readonly id: number; readonly method: string; readonly params: object },
): Promise<{ status: number; body: string }> {
  const body = JSON.stringify({ jsonrpc: "2.0", ...message });
  return new Promise((resolve, reject) => {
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
