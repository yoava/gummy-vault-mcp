import type { FileHandle } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { readBounded } from "./fd.js";

/** A handle over `text` that hands out at most `chunk` bytes per read and counts the reads. */
function fakeHandle(text: string, chunk = Infinity): { handle: FileHandle; reads: () => number } {
  const bytes = new TextEncoder().encode(text);
  let reads = 0;
  const handle = {
    read: (buffer: Uint8Array, offset: number, length: number, position: number) => {
      reads += 1;
      const part = bytes.subarray(position, position + Math.min(length, chunk));
      buffer.set(part, offset);
      return Promise.resolve({ bytesRead: part.length, buffer });
    },
  };
  return { handle: handle as unknown as FileHandle, reads: () => reads };
}

const decode = (read: { readonly bytes: Uint8Array; readonly more: boolean } | undefined): [string, boolean] | undefined =>
  read === undefined ? undefined : [new TextDecoder().decode(read.bytes), read.more];

describe("TASK-040 AC-1 (PRD-001.R4): a bounded read returns the stat size's bytes and says whether more follow", () => {
  it("reads a whole file and finds its end", async () => {
    const { handle, reads } = fakeHandle("hello");
    expect(decode(await readBounded(handle, 5, 100))).toEqual(["hello", false]);
    expect(reads()).toBe(2);
  });

  it("reads an empty file once", async () => {
    const { handle, reads } = fakeHandle("");
    expect(decode(await readBounded(handle, 0, 100))).toEqual(["", false]);
    expect(reads()).toBe(1);
  });

  it("joins short reads", async () => {
    const { handle } = fakeHandle("hello", 2);
    expect(decode(await readBounded(handle, 5, 5))).toEqual(["hello", false]);
  });

  it("says more follow when a file reads past its stat size, returning only that size", async () => {
    const { handle } = fakeHandle("hello, world");
    expect(decode(await readBounded(handle, 5, 100))).toEqual(["hello", true]);
    const empty = fakeHandle("private: true\n");
    expect(decode(await readBounded(empty.handle, 0, 100))).toEqual(["", true]);
  });

  it("returns fewer bytes for a file that shrank", async () => {
    const { handle } = fakeHandle("hel");
    expect(decode(await readBounded(handle, 5, 100))).toEqual(["hel", false]);
  });

  it("refuses a size over the bound without reading", async () => {
    const { handle, reads } = fakeHandle("hello");
    expect(await readBounded(handle, 5, 4)).toBeUndefined();
    expect(reads()).toBe(0);
  });
});
