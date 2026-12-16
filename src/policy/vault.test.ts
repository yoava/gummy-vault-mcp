import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { OpenedFile } from "../contracts.js";
import { LinuxResolver, type OpenStatus, type StatusResolver, type WalkEntry } from "../resolver/resolver.js";
import { isTextPath, TypeVault } from "./vault.js";

const types = { md: "text/markdown", json: "application/json", png: "image/png" };
const encode = (text: string): Uint8Array => new TextEncoder().encode(text);

class FakeResolver implements StatusResolver {
  constructor(private readonly files: Record<string, Uint8Array | OpenStatus>) {}
  openStatus(rel: string): Promise<OpenStatus> {
    const entry = this.files[rel];
    if (entry === undefined) return Promise.resolve({ ok: false, reason: "missing" });
    if (entry instanceof Uint8Array) return Promise.resolve({ ok: true, file: { rel, bytes: entry } });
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

describe("type vault", () => {
  it("PRD-001.R14: marks only text types as searchable, by path alone", () => {
    expect(isTextPath(types, "notes/a.md")).toBe(true);
    expect(isTextPath(types, "a/b.JSON")).toBe(true);
    expect(isTextPath(types, "img/b.png")).toBe(false);
    expect(isTextPath(types, "doc.pdf")).toBe(false);
    expect(isTextPath(types, "noext")).toBe(false);
  });

  it("PRD-001.R46: denies every path with a dot segment", () => {
    const vault = new TypeVault({ types }, new FakeResolver({}));
    expect(vault.pathRule(".hidden/a.md")).toBe("dot");
    expect(vault.pathRule("a/.obsidian/x.json")).toBe("dot");
    expect(vault.pathRule("a/.note.md")).toBe("dot");
    expect(vault.pathRule("a/b.md")).toBeUndefined();
  });

  it("PRD-001.R3: denies an extension outside config.types, matched case-insensitively", () => {
    const vault = new TypeVault({ types }, new FakeResolver({}));
    expect(vault.pathRule("a/b.exe")).toBe("type");
    expect(vault.pathRule("a/README")).toBe("type");
    expect(vault.pathRule("a/trailing.")).toBe("type");
    expect(vault.pathRule("a/x.constructor")).toBe("type");
    expect(vault.pathRule("a/B.MD")).toBeUndefined();
  });

  it("PRD-001.R2: treats an invalid path as outside the root", () => {
    const vault = new TypeVault({ types }, new FakeResolver({}));
    expect(vault.pathRule("../a.md")).toBe("outside-root");
    expect(vault.pathRule("/a.md")).toBe("outside-root");
  });

  it("PRD-001.R3: serves text types as strict UTF-8 text and others as bytes", async () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    const vault = new TypeVault(
      { types },
      new FakeResolver({ "a.md": encode("# hi"), "b.png": png, "bad.md": new Uint8Array([0xff, 0xfe, 0x41]) }),
    );
    expect(await vault.get("a.md", 100)).toEqual({
      servable: true,
      rel: "a.md",
      mediaType: "text/markdown",
      text: "# hi",
      bytes: encode("# hi"),
    });
    expect(await vault.get("b.png", 100)).toEqual({ servable: true, rel: "b.png", mediaType: "image/png", bytes: png });
    expect(await vault.get("bad.md", 100)).toEqual({ servable: false, rule: "unparseable" });
  });

  it("PRD-001.R9: passes resolver denials through and denies on any thrown error", async () => {
    const throwing = new FakeResolver({});
    throwing.openStatus = () => Promise.reject(new Error("boom"));
    expect(await new TypeVault({ types }, throwing).get("a.md", 1)).toEqual({ servable: false, rule: "unparseable" });
    const vault = new TypeVault({ types }, new FakeResolver({ "s.md": { ok: false, reason: "special" } }));
    expect(await vault.get("s.md", 1)).toEqual({ servable: false, rule: "special" });
    expect(await vault.get("none.md", 1)).toEqual({ servable: false, rule: "missing" });
    expect(await vault.get(".x/a.md", 1)).toEqual({ servable: false, rule: "dot" });
  });

  it("PRD-001.R11: candidates are the sorted paths that pass the path rules", async () => {
    const vault = new TypeVault(
      { types },
      new FakeResolver({ "b.md": encode(""), "a.exe": encode(""), ".x/c.md": encode(""), "a/d.json": encode("") }),
    );
    const paths: string[] = [];
    for await (const rel of vault.candidates()) paths.push(rel);
    expect(paths).toEqual(["a/d.json", "b.md"]);
  });
});

describe.skipIf(process.platform !== "linux")("type vault on Linux", () => {
  it("PRD-001.R4: judges the bytes the resolver opened, denying symlinks", async () => {
    const base = await realpath(await mkdtemp(join(tmpdir(), "vault-")));
    try {
      await mkdir(join(base, "root"));
      await writeFile(join(base, "root", "a.md"), "alpha");
      await symlink(join(base, "root", "a.md"), join(base, "root", "l.md"));
      const resolver = await LinuxResolver.create(join(base, "root"));
      try {
        const vault = new TypeVault({ types }, resolver);
        expect(await vault.get("a.md", 100)).toMatchObject({ servable: true, text: "alpha" });
        expect(await vault.get("l.md", 100)).toEqual({ servable: false, rule: "special" });
        const paths: string[] = [];
        for await (const rel of vault.candidates()) paths.push(rel);
        expect(paths).toEqual(["a.md"]);
      } finally {
        await resolver.close();
      }
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });
});
