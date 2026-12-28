import { readFileSync } from "node:fs";

/** This process's user id map (user_namespaces(7)), or undefined where the platform has none. */
export function readUidMap(): string | undefined {
  try {
    return readFileSync("/proc/self/uid_map", "utf8");
  } catch {
    return undefined;
  }
}

/**
 * Whether the namespace `uidMap` describes knows `uid`. Every owner it does
 * not know, root or a stranger, shows as the same overflow id (nobody), so
 * the two cannot be told apart. No map means no namespace.
 */
export function mapsUid(uidMap: string | undefined, uid: number): boolean {
  if (uidMap === undefined) return true;
  return uidMap.split("\n").some((line) => {
    const [first, , count] = line.trim().split(/\s+/).map(Number);
    return first !== undefined && count !== undefined && uid >= first && uid < first + count;
  });
}
