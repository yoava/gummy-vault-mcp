/** Test support: an in-memory resolver and an fs call recorder. Not used by the server. */
import type { FileStat, OpenedFile } from "../contracts.js";
import type { OpenStatus, StatusResolver, WalkEntry } from "./resolver.js";

/** A fixed stat for in-memory bytes: same bytes length, same stat. */
export const statOf = (bytes: Uint8Array): FileStat => ({ dev: 1n, ino: 2n, size: BigInt(bytes.length), mtimeNs: 3n, ctimeNs: 4n });

/** Resolver over a map of rel to bytes or an open failure; dot segments are walked only when asked. */
export class FakeResolver implements StatusResolver {
  constructor(private readonly files: Record<string, Uint8Array | OpenStatus>) {}
  openStatus(rel: string): Promise<OpenStatus> {
    const entry = this.files[rel];
    if (entry === undefined) return Promise.resolve({ ok: false, reason: "missing" });
    if (entry instanceof Uint8Array) return Promise.resolve({ ok: true, file: { rel, bytes: entry, stat: statOf(entry) } });
    return Promise.resolve(entry);
  }
  async open(rel: string): Promise<OpenedFile | undefined> {
    const status = await this.openStatus(rel);
    return status.ok ? status.file : undefined;
  }
  async *walk(includeDot: (rel: string) => boolean): AsyncIterable<string> {
    for await (const entry of this.entries(includeDot)) yield entry.rel;
  }
  async *entries(includeDot: (rel: string) => boolean): AsyncIterable<WalkEntry> {
    await Promise.resolve();
    for (const rel of Object.keys(this.files).sort()) {
      if (rel.split("/").some((s) => s.startsWith(".")) && !includeDot(rel)) continue;
      yield { rel, kind: "file" };
    }
  }
}

type FsCalls = { armed: boolean; readonly seen: string[] };

/**
 * What `recordingFsPromises` noted while `armed`: one "name path" line per
 * call. Kept on globalThis, so a copy of this module loaded after
 * `vi.resetModules()` records into the same place.
 */
const holder = globalThis as unknown as Record<symbol, FsCalls | undefined>;
export const fsCalls: FsCalls = (holder[Symbol.for("gvm.fsCalls")] ??= { armed: false, seen: [] });

/** Every node:fs/promises call that looks up, opens or changes a path. */
const RECORDED = ["open", "lstat", "stat", "opendir", "readdir", "readlink", "realpath", "readFile", "mkdir", "link", "rename"];

/**
 * A passthrough node:fs/promises that notes each RECORDED call in `fsCalls`
 * while armed, shared by the resolver and writer attack tests:
 * `vi.mock("node:fs/promises", async (actual) => (await import("../resolver/testing.js")).recordingFsPromises(await actual()))`.
 */
export function recordingFsPromises<T extends object>(actual: T): T {
  const wrapped: Record<string, unknown> = { ...(actual as Record<string, unknown>) };
  for (const name of RECORDED) {
    const real = wrapped[name];
    if (typeof real !== "function") throw new Error(`node:fs/promises has no ${name}`);
    wrapped[name] = (...args: unknown[]): unknown => {
      if (fsCalls.armed) fsCalls.seen.push(`${name} ${String(args[0])}`);
      const result: unknown = Reflect.apply(real, undefined, args);
      return result;
    };
  }
  return wrapped as T;
}

/** The fs/promises calls `action` makes, recorded from its start to its end. */
export async function fsCallsDuring<T>(action: () => Promise<T>): Promise<{ readonly result: T; readonly calls: string[] }> {
  fsCalls.seen.length = 0;
  fsCalls.armed = true;
  try {
    const result = await action();
    return { result, calls: [...fsCalls.seen] };
  } finally {
    fsCalls.armed = false;
  }
}
