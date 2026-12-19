/** Test support for the host and root-type checks. Not used by the server. */
import { readdir, readlink } from "node:fs/promises";
import { rootTypeCheck, type RootType } from "./root-type.js";

export const EXT4 = 0xef53;
export const V9FS = 0x01021997;

/** One statfs call: the path asked and, for a `/proc/self/fd` entry, the folder it held. */
export interface StatfsCall {
  readonly path: string;
  readonly held?: string;
}

/**
 * The root check of a WSL 2 host whose statfs answers `types` in call order
 * (the last repeats), noting each call.
 */
export function wsl2RootType(types: readonly number[]): { readonly rootType: RootType; readonly calls: StatfsCall[] } {
  const calls: StatfsCall[] = [];
  const rootType = rootTypeCheck(
    () => ({ platform: "linux", wsl: "wsl2" }),
    async (path) => {
      calls.push(path.startsWith("/proc/self/fd/") ? { path, held: await readlink(path) } : { path });
      const type = types[Math.min(calls.length, types.length) - 1];
      if (type === undefined) throw new Error("no statfs type given");
      return { type };
    },
  );
  return { rootType, calls };
}

/** What this process holds open, by kernel path (Linux only). */
export async function heldPaths(): Promise<string[]> {
  const held: string[] = [];
  for (const fd of await readdir("/proc/self/fd")) {
    try {
      held.push(await readlink(`/proc/self/fd/${fd}`));
    } catch {
      // Closed since the listing, such as the listing's own descriptor.
    }
  }
  return held;
}
