import type { Stats } from "node:fs";

/** Mode bits that let group or other change a file the server trusts. */
export const GROUP_OTHER_WRITE = 0o022;

/** Who may own what `requireOwner` checks: the server's user, or also root (a folder such as `/etc/x`). */
export type Owners = "user" | "user or root";

/**
 * Refuses a file or folder not owned by one of `owners`, or with any of
 * `bits` set in its mode; `problem` names what those bits allow and the fix.
 */
export function requireOwner(stat: Stats, what: string, bits: number, problem: string, owners: Owners = "user"): void {
  if (stat.uid !== process.getuid?.() && !(owners === "user or root" && stat.uid === 0)) {
    throw new Error(`${what} is not owned by the server's ${owners}; chown it to that user`);
  }
  if ((stat.mode & bits) !== 0) {
    throw new Error(`${what} is ${problem}`);
  }
}
