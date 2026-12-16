import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { contentFacts, FactStore, pathFacts, type FactsEntry, type FileStat } from "./facts.js";

const BOUND = 4096;
const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);
const note = (text: string) => contentFacts("n.md", utf8(text), BOUND);
const props = (text: string) => {
  const { properties } = note(text);
  return properties === "unknown" ? "unknown" : Object.fromEntries(properties);
};
const tags = (text: string) => {
  const facts = note(text);
  return facts.tags === "unknown" ? "unknown" : [...facts.tags].sort();
};

describe("ADR-003 AC-16: path facts", () => {
  it("PRD-001.R62: NFC-normalizes the path and lowercases the extension", () => {
    expect(pathFacts("café/Note.MD", "file")).toEqual({ path: "café/Note.MD", kind: "file", extension: "md" });
  });

  it("PRD-001.R62: a folder or a name without extension has none", () => {
    expect(pathFacts("a.b", "folder").extension).toBeUndefined();
    expect(pathFacts("README", "file").extension).toBeUndefined();
    expect(pathFacts(".hidden", "file").extension).toBeUndefined();
    expect(pathFacts("", "folder").path).toBe("");
  });

  it.each(["", "/abs.md", "a//b.md", "a/../b.md", "a\\b.md"])("PRD-001.R62: refuses %j as a file path", (rel) => {
    expect(() => pathFacts(rel, "file")).toThrow(TypeError);
  });
});

describe("ADR-003 AC-16: content facts", () => {
  it("PRD-001.R62: keeps property values typed", () => {
    expect(props("---\nsensitive: true\nlabel: \"true\"\nlevel: 3\nlist: [a, 1]\n---\nbody\n")).toEqual({
      sensitive: true,
      label: "true",
      level: 3,
      list: ["a", 1],
    });
  });

  it("PRD-001.R62: a note without frontmatter and an empty block have known-empty properties", () => {
    expect(props("# Title\n\nText\n")).toEqual({});
    expect(props("---\n---\nText\n")).toEqual({});
    expect(props("---\n# only a comment\n---\n")).toEqual({});
  });

  it("PRD-001.R62: reads CRLF frontmatter and skips a byte order mark", () => {
    expect(props("﻿---\r\nkey: v\r\n---\r\nbody\r\n")).toEqual({ key: "v" });
  });

  it("PRD-001.R62: non-Markdown files have known-empty properties and tags", () => {
    const facts = contentFacts("a.txt", utf8("---\nsensitive: true\n---\n#tag\n"), BOUND);
    expect(facts.properties).toEqual(new Map());
    expect(facts.tags).toEqual(new Set());
    expect(facts.encrypted).toBe(false);
  });

  it.each([
    ["duplicate key", "---\na: 1\na: 2\n---\n"],
    ["unparseable YAML", "---\na: [1, 2\n---\n"],
    ["unclosed block", "---\na: 1\n"],
    ["non-mapping frontmatter", "---\n- a\n- b\n---\n"],
    ["non-string key", "---\n1: a\n---\n"],
    ["boolean key", "---\ntrue: a\n---\n"],
  ])("ADR-003 AC-5: %s makes properties and tags unknown", (_, text) => {
    expect(props(text)).toBe("unknown");
    expect(tags(`${text}#t\n`)).toBe("unknown");
  });

  it("ADR-003 AC-5: a note over the size bound has unknown properties and tags", () => {
    const facts = contentFacts("n.md", utf8(`---\na: 1\n---\n${"x".repeat(BOUND)}`), BOUND);
    expect(facts.properties).toBe("unknown");
    expect(facts.tags).toBe("unknown");
    expect(facts.encrypted).toBe(false);
  });

  it("ADR-003 AC-5: invalid UTF-8 or unread bytes give unknown", () => {
    expect(contentFacts("n.md", new Uint8Array([0x2d, 0xff, 0xfe]), BOUND).properties).toBe("unknown");
    expect(contentFacts("n.md", undefined, BOUND)).toEqual({ properties: "unknown", tags: "unknown", encrypted: undefined });
    expect(contentFacts("a.png", undefined, BOUND).encrypted).toBeUndefined();
  });

  it("PRD-001.R6: the git-crypt header marks ciphertext; a ciphertext note's content facts are unknown", () => {
    const header = new Uint8Array([0, 0x47, 0x49, 0x54, 0x43, 0x52, 0x59, 0x50, 0x54, 0, 1, 2, 3]);
    expect(contentFacts("n.md", header, BOUND)).toEqual({ properties: "unknown", tags: "unknown", encrypted: true });
    expect(contentFacts("a.pdf", header, BOUND).encrypted).toBe(true);
    expect(contentFacts("n.md", header.subarray(0, 9), BOUND).encrypted).toBe(false);
  });

  it("PRD-001.R62: frontmatter tags as a string or a list, without '#', case-folded", () => {
    expect(tags("---\ntags: Alpha, beta gamma\n---\n")).toEqual(["alpha", "beta", "gamma"]);
    expect(tags("---\ntags: ['#Work/Project', x]\n---\n")).toEqual(["work/project", "x"]);
    expect(tags("---\ntags:\n---\n")).toEqual([]);
  });

  it("ADR-003 AC-5: a frontmatter tags value that is not text makes tags unknown, properties stay known", () => {
    const facts = note("---\ntags: [1, a]\nk: v\n---\n");
    expect(facts.tags).toBe("unknown");
    expect(facts.properties).toEqual(new Map<string, unknown>([["tags", [1, "a"]], ["k", "v"]]));
  });

  it("PRD-001.R62: inline tags in the body, folded, merged with frontmatter tags", () => {
    expect(tags("---\ntags: a\n---\nText #Inline and #nested/Tag.\n#start (#paren)\n")).toEqual([
      "a",
      "inline",
      "nested/tag",
      "start",
    ]);
  });

  it("PRD-001.R46: tags fold case and drop the emoji variation selector", () => {
    expect(tags("#Café #❤️\n")).toEqual(["café", "❤"]);
  });

  it("PRD-001.R62: headings, numbers, mid-word hashes and code are not tags", () => {
    const text = [
      "# Heading",
      "## Sub",
      "#123 issue x#y",
      "`#inline` and ``#double ` code`` but #real",
      "```",
      "#fenced",
      "```",
      "~~~~ js",
      "#tilde",
      "~~~",
      "still #fencedtoo",
      "~~~~",
      "#after",
    ].join("\n");
    expect(tags(text)).toEqual(["after", "real"]);
  });

  it("ADR-003 AC-5: an unclosed fence makes tags unknown, not hidden", () => {
    expect(note("#before\n```\n#inside\n").tags).toBe("unknown");
  });

  it("PRD-001.R62: a backtick run whose info string holds a backtick opens no fence", () => {
    expect(tags("```a`b\n#visible\n")).toEqual(["visible"]);
  });

  it("PRD-001.R62: tags under any spelling of tags or tag are united", () => {
    expect(tags("---\nTags: a\ntag: b\nTAGS: [c]\n---\n")).toEqual(["a", "b", "c"]);
    expect(note("---\ntags: a\nTag: 3\n---\n").tags).toBe("unknown");
  });
});

interface Scratch {
  readonly dir: string;
  readonly git: string;
  readonly log: string;
}

const realGit = execFileSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
const gitEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };

function git(cwd: string, ...args: string[]): void {
  execFileSync(realGit, ["-c", "core.hooksPath=/dev/null", ...args], { cwd, env: gitEnv, stdio: "ignore" });
}

let scratch: Scratch;

beforeAll(async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "facts-")));
  const log = join(dir, "git.log");
  const wrapper = join(dir, "git-wrapper");
  // Logs each git invocation's first argument, then runs the real git.
  await writeFile(wrapper, `#!/bin/sh\necho "$1" >> '${log}'\nexec '${realGit}' "$@"\n`);
  await chmod(wrapper, 0o755);
  scratch = { dir, git: wrapper, log };
});

afterAll(async () => {
  await rm(scratch.dir, { recursive: true, force: true });
});

async function calls(): Promise<string[]> {
  try {
    return (await readFile(scratch.log, "utf8")).split("\n").filter((line) => line !== "");
  } catch {
    return [];
  }
}

async function freshDir(name: string): Promise<string> {
  const dir = join(scratch.dir, name);
  await mkdir(dir, { recursive: true });
  return dir;
}

function stat(overrides: Partial<FileStat> = {}): FileStat {
  return { dev: 1n, ino: 2n, size: 3n, mtimeNs: 4n, ctimeNs: 5n, ...overrides };
}

function counted(text: string): { readonly read: () => Promise<Uint8Array | undefined>; readonly count: () => number } {
  let n = 0;
  return {
    read: () => {
      n += 1;
      return Promise.resolve(utf8(text));
    },
    count: () => n,
  };
}

describe("ADR-003 AC-19: fact cache", () => {
  it.each(["dev", "ino", "size", "mtimeNs", "ctimeNs"] as const)(
    "ADR-003 AC-19: reuses content facts while the stat matches and recomputes when %s changes",
    async (field) => {
      const store = new FactStore({ root: await freshDir(`cache-${field}`), maxContentBytes: BOUND, git: scratch.git });
      const reader = counted("---\nk: v\n---\n");
      const entry: FactsEntry = { kind: "file", rel: "a.md", stat: stat(), read: reader.read };
      await store.facts([entry]);
      const again = await store.facts([entry]);
      expect(reader.count()).toBe(1);
      expect(again.facts[0]?.properties).toEqual(new Map([["k", "v"]]));
      await store.facts([{ ...entry, stat: stat({ [field]: 99n }) }]);
      expect(reader.count()).toBe(2);
    },
  );

  it("ADR-003 AC-19: the cache is bounded, evicting the least recently used path", async () => {
    const store = new FactStore({ root: await freshDir("lru"), maxContentBytes: BOUND, maxEntries: 2, git: scratch.git });
    const readers = ["a", "b", "c"].map(() => counted("x"));
    const entry = (i: number): FactsEntry => ({
      kind: "file",
      rel: `${String(i)}.md`,
      stat: stat(),
      read: readers[i]?.read ?? (() => Promise.resolve(undefined)),
    });
    await store.facts([entry(0), entry(1)]);
    await store.facts([entry(0)]);
    await store.facts([entry(2)]);
    expect(store.size.content).toBe(2);
    await store.facts([entry(0), entry(1)]);
    expect(readers.map((r) => r.count())).toEqual([1, 2, 1]);
  });

  it("ADR-003 AC-19: bytes that could not be read are not cached", async () => {
    const store = new FactStore({ root: await freshDir("unread"), maxContentBytes: BOUND, git: scratch.git });
    let n = 0;
    const entry: FactsEntry = {
      kind: "file",
      rel: "a.md",
      stat: stat(),
      read: () => {
        n += 1;
        return Promise.resolve(undefined);
      },
    };
    const first = await store.facts([entry]);
    await store.facts([entry]);
    expect(first.facts[0]?.properties).toBe("unknown");
    expect(n).toBe(2);
  });

  it("ADR-003 AC-16: a folder has known-empty content facts and is never read", async () => {
    const store = new FactStore({ root: await freshDir("folder"), maxContentBytes: BOUND, git: scratch.git });
    const { facts, probeError } = await store.facts([{ kind: "folder", rel: "Notes" }]);
    expect(probeError).toBeUndefined();
    expect(facts[0]).toEqual({
      path: "Notes",
      kind: "folder",
      extension: undefined,
      properties: new Map(),
      tags: new Set(),
      gitCryptCovered: false,
      encrypted: false,
    });
  });
});

describe("PRD-001.R6: git-crypt coverage", () => {
  let top: string;
  let root: string;

  beforeAll(async () => {
    top = await freshDir("repo");
    git(top, "init", "-q");
    root = join(top, "vault");
    await mkdir(join(root, "secret"), { recursive: true });
    await mkdir(join(root, "sub"), { recursive: true });
    await writeFile(join(top, ".gitattributes"), "vault/secret/** filter=git-crypt\n*.key filter=git-crypt-other\n");
    await writeFile(join(root, "lfs.bin"), "");
    await writeFile(join(root, ".gitattributes"), "*.bin filter=lfs\n");
  });

  it("ADR-003 AC-5: a vault outside any git repository is not covered", async () => {
    const store = new FactStore({ root: await freshDir("plain"), maxContentBytes: BOUND, git: scratch.git });
    expect(await store.coverage(["a.md", ""])).toEqual({
      covered: new Map([
        ["a.md", false],
        ["", false],
      ]),
      probeError: undefined,
    });
    expect(await store.probe()).toBeUndefined();
  });

  it("PRD-001.R6: filter=git-crypt and filter=git-crypt-<key> cover, other filters do not", async () => {
    const store = new FactStore({ root, maxContentBytes: BOUND, git: scratch.git });
    const { covered, probeError } = await store.coverage(["secret/a.md", "sub/x.key", "lfs.bin", "sub/b.md", ""]);
    expect(probeError).toBeUndefined();
    expect(Object.fromEntries(covered)).toEqual({
      "secret/a.md": true,
      "sub/x.key": true,
      "lfs.bin": false,
      "sub/b.md": false,
      "": false,
    });
    expect(await store.probe()).toBeUndefined();
  });

  it("ADR-003 AC-5: a broken gitlink is a probe error, not an absent repository", async () => {
    const dir = await freshDir("gitlink");
    await writeFile(join(dir, ".git"), `gitdir: ${join(scratch.dir, "missing-gitdir")}\n`);
    const store = new FactStore({ root: dir, maxContentBytes: BOUND, git: scratch.git });
    const result = await store.coverage(["a.md"]);
    expect(result.covered.get("a.md")).toBeUndefined();
    expect(result.probeError).toEqual(expect.any(String));
  });

  it("ADR-003 AC-19: coverage answered while attribute files changed is not trusted", async () => {
    const top = await freshDir("race");
    git(top, "init", "-q");
    await writeFile(join(top, ".gitattributes"), "a.md filter=lfs\n");
    const slow = join(scratch.dir, "git-slow");
    await writeFile(slow, `#!/bin/sh\n[ "$1" = check-attr ] && sleep 1\nexec '${realGit}' "$@"\n`);
    await chmod(slow, 0o755);
    const store = new FactStore({ root: top, maxContentBytes: BOUND, git: slow });
    await store.coverage(["b.md"]);
    const first = store.coverage(["a.md"]);
    await new Promise((done) => setTimeout(done, 300));
    await writeFile(join(top, ".gitattributes"), "a.md filter=git-crypt\n# changed\n");
    const second = store.coverage(["c.md"]);
    const stale = await first;
    await second;
    expect(stale.covered.get("a.md")).toBeUndefined();
    expect(stale.probeError).toEqual(expect.any(String));
    expect((await store.coverage(["a.md"])).covered.get("a.md")).toBe(true);
  });

  it("ADR-003 AC-5: a failed probe gives unknown coverage and reports it", async () => {
    const store = new FactStore({ root, maxContentBytes: BOUND, git: join(scratch.dir, "no-such-git") });
    const result = await store.facts([{ kind: "folder", rel: "secret" }]);
    expect(result.facts[0]?.gitCryptCovered).toBeUndefined();
    expect(result.probeError).toEqual(expect.any(String));
    expect(await store.probe()).toEqual(expect.any(String));
  });

  it("PRD-001.R6: system and global git config are ignored", async () => {
    const globalAttributes = join(scratch.dir, "global-attributes");
    const globalConfig = join(scratch.dir, "global-config");
    await writeFile(globalAttributes, "* filter=git-crypt\n");
    await writeFile(globalConfig, `[core]\n\tattributesFile = ${globalAttributes}\n`);
    const saved = process.env.GIT_CONFIG_GLOBAL;
    process.env.GIT_CONFIG_GLOBAL = globalConfig;
    try {
      const store = new FactStore({ root, maxContentBytes: BOUND, git: scratch.git });
      expect((await store.coverage(["sub/b.md"])).covered.get("sub/b.md")).toBe(false);
    } finally {
      if (saved === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = saved;
    }
  });

  it("ADR-003 AC-19: one check-attr per batch, and cached coverage needs no probe", async () => {
    const store = new FactStore({ root, maxContentBytes: BOUND, git: scratch.git, batchSize: 2 });
    const before = (await calls()).length;
    const rels = ["sub/1.md", "sub/2.md", "sub/3.md", "sub/4.md", "sub/5.md"];
    await store.coverage(rels);
    expect((await calls()).slice(before)).toEqual(["rev-parse", "check-attr", "check-attr", "check-attr"]);
    await store.coverage(rels);
    expect((await calls()).length - before).toBe(4);
    expect(store.size.coverage).toBe(5);
  });

  it("ADR-003 AC-19: a changed .gitattributes under the root invalidates coverage", async () => {
    const store = new FactStore({ root, maxContentBytes: BOUND, git: scratch.git });
    expect((await store.coverage(["sub/c.md"])).covered.get("sub/c.md")).toBe(false);
    await writeFile(join(root, "sub", ".gitattributes"), "c.md filter=git-crypt\n");
    expect((await store.coverage(["sub/c.md"])).covered.get("sub/c.md")).toBe(true);
    await rm(join(root, "sub", ".gitattributes"));
    expect((await store.coverage(["sub/c.md"])).covered.get("sub/c.md")).toBe(false);
  });

  it("ADR-003 AC-19: a changed .gitattributes above the root invalidates coverage", async () => {
    const store = new FactStore({ root, maxContentBytes: BOUND, git: scratch.git });
    expect((await store.coverage(["sub/d.md"])).covered.get("sub/d.md")).toBe(false);
    const original = await readFile(join(top, ".gitattributes"), "utf8");
    await writeFile(join(top, ".gitattributes"), `${original}vault/sub/d.md filter=git-crypt\n`);
    try {
      expect((await store.coverage(["sub/d.md"])).covered.get("sub/d.md")).toBe(true);
    } finally {
      await writeFile(join(top, ".gitattributes"), original);
    }
  });

  it("ADR-003 AC-19: a changed $GIT_DIR/info/attributes invalidates coverage", async () => {
    const store = new FactStore({ root, maxContentBytes: BOUND, git: scratch.git });
    expect((await store.coverage(["sub/e.md"])).covered.get("sub/e.md")).toBe(false);
    await mkdir(join(top, ".git", "info"), { recursive: true });
    await writeFile(join(top, ".git", "info", "attributes"), "vault/sub/e.md filter=git-crypt\n");
    try {
      expect((await store.coverage(["sub/e.md"])).covered.get("sub/e.md")).toBe(true);
    } finally {
      await rm(join(top, ".git", "info", "attributes"));
    }
  });

  it("PRD-001.R62: facts() combines path, content and coverage facts", async () => {
    const store = new FactStore({ root, maxContentBytes: BOUND, git: scratch.git });
    const { facts } = await store.facts([
      { kind: "file", rel: "secret/Plan.MD", stat: stat(), read: counted("---\nsensitive: true\n---\n#Draft\n").read },
    ]);
    expect(facts[0]).toEqual({
      path: "secret/Plan.MD",
      kind: "file",
      extension: "md",
      properties: new Map([["sensitive", true]]),
      tags: new Set(["draft"]),
      gitCryptCovered: true,
      encrypted: false,
    });
  });

  it("PRD-001.R62: coverage refuses a path the vault could never hold", async () => {
    const store = new FactStore({ root, maxContentBytes: BOUND, git: scratch.git });
    await expect(store.coverage(["../outside.md"])).rejects.toThrow(TypeError);
  });
});
