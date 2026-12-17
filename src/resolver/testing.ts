/** Test support: an in-memory resolver. Not used by the server. */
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
