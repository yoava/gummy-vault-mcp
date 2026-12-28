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
 * the two cannot be told apart. Without a map, or with one that does not read
 * as one, nothing shows a namespace, so every id counts as known.
 */
export function mapsUid(uidMap: string | undefined, uid: number): boolean {
  const lines = (uidMap ?? "").split("\n").filter((line) => line.trim() !== "");
  const ranges = lines.flatMap((line) => {
    const [, first, count] = /^\s*(\d+)\s+\d+\s+(\d+)\s*$/.exec(line) ?? [];
    return first === undefined || count === undefined ? [] : [{ first: Number(first), count: Number(count) }];
  });
  if (ranges.length === 0 || ranges.length < lines.length) return true;
  return ranges.some(({ first, count }) => uid >= first && uid < first + count);
}
