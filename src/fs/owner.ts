import type { Stats } from "node:fs";

/**
 * Refuses a file or folder not owned by this process's user, or with any
 * of `bits` set in its mode; `problem` names what those bits allow and the fix.
 */
export function requireOwner(stat: Stats, what: string, bits: number, problem: string): void {
  if (stat.uid !== process.getuid?.()) {
    throw new Error(`${what} is not owned by the server's user`);
  }
  if ((stat.mode & bits) !== 0) {
    throw new Error(`${what} is ${problem}`);
  }
}
