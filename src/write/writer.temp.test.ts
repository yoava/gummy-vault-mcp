import type { FileHandle } from "node:fs/promises";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { writeTemp } from "./writer.js";

/** What the fake file handle and unlink were asked, and the step that fails; no file system is touched. */
const fake = vi.hoisted(() => ({ calls: [] as string[], failing: "" }));

vi.mock("node:fs/promises", async (actual) => {
  const step = (name: string) => (): Promise<void> => {
    fake.calls.push(name);
    return name === fake.failing ? Promise.reject(Object.assign(new Error(`${name} failed`), { code: "EIO" })) : Promise.resolve();
  };
  const handle = { writeFile: step("write"), chmod: step("chmod"), sync: step("sync"), close: step("close") };
  return {
    ...(await actual<object>()),
    open: (path: string) => {
      fake.calls.push(`open ${path}`);
      return Promise.resolve(handle);
    },
    unlink: (path: string) => {
      fake.calls.push(`unlink ${path}`);
      return Promise.resolve();
    },
  };
});

describe("ADR-002: a temporary file whose writing fails", () => {
  beforeEach(() => {
    fake.calls.length = 0;
  });

  it.each(["write", "chmod", "sync", "close"])("ADR-002: a failed %s removes the temporary name and fails the write", async (failing) => {
    fake.failing = failing;
    await expect(writeTemp({ fd: 7 } as FileHandle, ".gvm-0.md", new Uint8Array([1]), 0o600)).rejects.toThrow(`${failing} failed`);
    const opened = fake.calls[0]?.slice("open ".length) ?? "";
    expect(opened).toBe("/proc/self/fd/7/.gvm-0.md");
    expect(fake.calls.at(-1)).toBe(`unlink ${opened}`);
  });

  it("ADR-002: a written one is closed and kept", async () => {
    fake.failing = "";
    await writeTemp({ fd: 7 } as FileHandle, ".gvm-0.md", new Uint8Array([1]), 0o600);
    expect(fake.calls.slice(1)).toEqual(["write", "chmod", "sync", "close"]);
  });
});
