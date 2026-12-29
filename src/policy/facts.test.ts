import { execFileSync } from "node:child_process";
import { chmod, lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { Tri } from "../contracts.js";
import { cpuTime, LINEAR_RATIO, scaling } from "../upload/testing.js";
import { contentFacts, FactStore, MAX_FRONTMATTER_BYTES, pathFacts, type FactsEntry, type FileStat } from "./facts.js";

const BOUND = 4096;
const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);
const note = (text: string) => contentFacts(utf8(text), true, BOUND);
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
    const facts = contentFacts(utf8("---\nsensitive: true\n---\n#tag\n"), false, BOUND);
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
    const facts = contentFacts(utf8(`---\na: 1\n---\n${"x".repeat(BOUND)}`), true, BOUND);
    expect(facts.properties).toBe("unknown");
    expect(facts.tags).toBe("unknown");
    expect(facts.encrypted).toBe(false);
  });

  it("TASK-041 (PRD-001.R52): an inline tag too long to match makes the tags unknown instead of throwing", () => {
    // 8 MiB less one byte: a file the default fileBytes admits.
    const facts = contentFacts(utf8(`#${"\u0436".repeat(4 * 1024 * 1024 - 1)}`), true, 8 * 1024 * 1024);
    expect(facts.tags).toBe("unknown");
    expect(facts.properties).toEqual(new Map());
  });

  it("TASK-053 (PRD-001.R52): tags whose seen forms are too many or would take more memory than the note give unknown tags", () => {
    for (const body of ["#a\u2014b ".repeat(60_000), `#${"a".repeat(5000)}\u0001b`, `#${"\uFDFA".repeat(5000)}`, `#${"\uFDFA".repeat(1000)} `.repeat(200)]) {
      expect(contentFacts(utf8(body), true, 8 * 1024 * 1024).tags).toBe("unknown");
    }
    for (const body of ["#\uFDFA", `#${"\u6F22".repeat(4000)}`, `#${"a".repeat(5000)} \u6F22`]) {
      expect(contentFacts(utf8(body), true, 8 * 1024 * 1024).tags).not.toBe("unknown");
    }
  });

  it("ADR-003 AC-5: invalid UTF-8 or unread bytes give unknown", () => {
    expect(contentFacts(new Uint8Array([0x2d, 0xff, 0xfe]), true, BOUND).properties).toBe("unknown");
    expect(contentFacts(undefined, true, BOUND)).toEqual({ properties: "unknown", tags: "unknown", encrypted: undefined });
    expect(contentFacts(undefined, false, BOUND).encrypted).toBeUndefined();
  });

  it("PRD-001.R6: the git-crypt header marks ciphertext; a ciphertext note's content facts are unknown", () => {
    const header = new Uint8Array([0, 0x47, 0x49, 0x54, 0x43, 0x52, 0x59, 0x50, 0x54, 0, 1, 2, 3]);
    expect(contentFacts(header, true, BOUND)).toEqual({ properties: "unknown", tags: "unknown", encrypted: true });
    expect(contentFacts(header, false, BOUND).encrypted).toBe(true);
    expect(contentFacts(header.subarray(0, 9), true, BOUND).encrypted).toBe(false);
  });

  it("PRD-001.R62: frontmatter tags as a string or a list, without '#', case-folded", () => {
    expect(tags("---\ntags: Alpha, beta gamma\n---\n")).toEqual(["alpha", "beta", "gamma"]);
    expect(tags("---\ntags: ['#Work/Project', x]\n---\n")).toEqual(["work/project", "x"]);
    expect(tags("---\ntags:\n---\n")).toEqual([]);
  });

  it("TASK-053 AC-2 (PRD-001.R62): a key that only looks like tags makes tags unknown", () => {
    for (const key of ["tags\uFE0E", "Tag\uFE0E", "ta\u200Bgs", " tags", "\uFF54ags"]) expect(tags(`---\n"${key}": secret\n---\n`)).toBe("unknown");
    expect(tags('---\n"tags\uFE0F": secret\n---\n')).toEqual(["secret"]);
  });

  it("TASK-053 AC-1 (PRD-001.R62): tags written with an invisible character are kept as a reader sees them, with their parts", () => {
    const facts = note("---\ntags: ['sec\u200Bret', 'a\uFEFFb']\n---\n#pri\u00ADvate #plain #❤\uFE0F\n");
    expect(facts.tags).toEqual(new Set(["sec\u200Bret", "plain", "❤"]));
    expect(facts.seenTags).toEqual(new Set(["secret", "ab", "a", "b", "private", "pri"]));
    expect(note("#plain\n")).not.toHaveProperty("seenTags");
  });

  it("TASK-053 AC-3 (PRD-001.R62): a line end only some readers know, in the frontmatter, makes properties and tags unknown", () => {
    for (const text of ["---\rsecret: true\r---\r", "---\na: 1\rsecret: true\n---\n", "---\na: 1\n---\rx\n---\n", "---\na: 1 # b\u0085secret: true\n---\n", "---\u2028a: 1\n---\n"]) {
      expect(note(text), JSON.stringify(text)).toMatchObject({ properties: "unknown", tags: "unknown" });
    }
    expect(note("---\r\na: 1\r\n---\r\nx\ry").properties).toEqual(new Map([["a", 1]]));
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
      "paren",
      "start",
    ]);
  });

  it("PRD-001.R46: tags fold case and drop the emoji variation selector", () => {
    expect(tags("#Café #❤️\n")).toEqual(["café", "❤"]);
  });

  it("PRD-001.R62: headings, numbers and mid-word hashes are not tags", () => {
    expect(tags("# Heading\n## Sub\n#123 issue x#y\n#real\n")).toEqual(["real"]);
  });

  it("ADR-003 review F5 (PRD-001.R62): tags in code, emphasis and brackets count, so no rendering choice hides one", () => {
    const text = [
      "`#inline` and ``#double ` code``",
      "```",
      "#fenced",
      "```",
      "~~~~ js",
      "#tilde",
      "~~~~",
      "```a`b",
      "#visible",
      "\\` #escaped \\`",
      "<div>",
      "```",
      "</div>",
      "",
      "#html",
      "**#bold** and (#paren) *#star*",
      "```",
      "#unclosed",
    ].join("\n");
    expect(tags(text)).toEqual(
      ["bold", "double", "escaped", "fenced", "html", "inline", "paren", "star", "tilde", "unclosed", "visible"].sort(),
    );
  });

  it("ADR-003 review F5 (PRD-001.R62): a hash after a letter, digit, _, /, # or & starts no tag", () => {
    expect(tags("x#a 1#b _#c /#d ##e &#123; &#x41; # f _#under_\n")).toEqual([]);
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

const SECOND = 1_000_000_000n;

/** A clock an hour past every file's timestamps, so no input is racy. */
function later(): bigint {
  return BigInt(Date.now()) * 1_000_000n + 3600n * SECOND;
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
      const entry: FactsEntry = { kind: "file", rel: "a.md", stat: stat({ size: 13n }), markdown: true, read: reader.read };
      await store.facts([entry]);
      const again = await store.facts([entry]);
      expect(reader.count()).toBe(1);
      expect(again.facts[0]?.properties).toEqual(new Map([["k", "v"]]));
      await store.facts([{ ...entry, stat: stat({ size: 13n, [field]: 99n }) }]);
      expect(reader.count()).toBe(2);
    },
  );

  it("TASK-041 (PRD-001.R52): one call over many notes lets other requests run between them", async () => {
    const store = new FactStore({ root: await freshDir("paced"), maxContentBytes: 64 * 1024, git: scratch.git });
    // Frontmatter near its bound, one of the slowest shapes to parse: seconds for the whole call.
    const keys = Array.from({ length: 1000 }, (_, i) => `? k${i.toString(36)}`).join("\n");
    const text = `---\n${keys}\n---\n`;
    const entries = Array.from({ length: 100 }, (_, i): FactsEntry => ({
      kind: "file",
      rel: `${String(i)}.md`,
      stat: stat({ size: BigInt(text.length) }),
      markdown: true,
      read: () => Promise.resolve(utf8(text)),
    }));
    // Coverage is known, so the call has nothing to wait for.
    const known = new Map(entries.map(({ rel }): [string, false] => [rel, false]));
    let turns = 0;
    let running = true;
    const count = (): void => {
      turns += 1;
      if (running) setImmediate(count);
    };
    setImmediate(count);
    await store.facts(entries, known);
    running = false;
    expect(turns).toBeGreaterThan(2);
  }, 60_000);

  it("ADR-003 AC-19: the cache is bounded, evicting the least recently used path", async () => {
    const store = new FactStore({ root: await freshDir("lru"), maxContentBytes: BOUND, maxEntries: 2, git: scratch.git });
    const readers = ["a", "b", "c"].map(() => counted("x"));
    const entry = (i: number): FactsEntry => ({
      kind: "file",
      rel: `${String(i)}.md`,
      stat: stat({ size: 1n }),
      markdown: true,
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
      markdown: true,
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
    const store = new FactStore({ root, maxContentBytes: BOUND, git: scratch.git, batchSize: 2, now: later });
    const before = (await calls()).length;
    const rels = ["sub/1.md", "sub/2.md", "sub/3.md", "sub/4.md", "sub/5.md"];
    await store.coverage(rels);
    expect((await calls()).slice(before)).toEqual(["rev-parse", "config", "check-attr", "check-attr", "check-attr"]);
    await store.coverage(rels);
    expect((await calls()).length - before).toBe(5);
    expect(store.size.coverage).toBe(5);
  });

  it("ADR-003 AC-19: a changed .gitattributes under the root invalidates coverage", async () => {
    const store = new FactStore({ root, maxContentBytes: BOUND, git: scratch.git, now: later });
    expect((await store.coverage(["sub/c.md"])).covered.get("sub/c.md")).toBe(false);
    await writeFile(join(root, "sub", ".gitattributes"), "c.md filter=git-crypt\n");
    expect((await store.coverage(["sub/c.md"])).covered.get("sub/c.md")).toBe(true);
    await rm(join(root, "sub", ".gitattributes"));
    expect((await store.coverage(["sub/c.md"])).covered.get("sub/c.md")).toBe(false);
  });

  it("ADR-003 AC-19: a changed .gitattributes above the root invalidates coverage", async () => {
    const store = new FactStore({ root, maxContentBytes: BOUND, git: scratch.git, now: later });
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
    const store = new FactStore({ root, maxContentBytes: BOUND, git: scratch.git, now: later });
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
      { kind: "file", rel: "secret/Plan.MD", stat: stat({ size: 31n }), markdown: true, read: counted("---\nsensitive: true\n---\n#Draft\n").read },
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

  it("TASK-012 AC-7 (PRD-001.R62): coverage refuses a path any segment rule refuses, not only one parseRel refuses", async () => {
    const store = new FactStore({ root, maxContentBytes: BOUND, git: scratch.git });
    for (const rel of ["NUL.md", "notes/PROGRA~1/a.md", "a:b.md", "notes/..namedfork/rsrc", "note.md."]) {
      await expect(store.coverage(["sub/b.md", rel]), rel).rejects.toThrow(`not a vault path: ${JSON.stringify(rel)}`);
    }
    expect((await store.coverage(["sub/b.md"])).covered.get("sub/b.md")).toBe(false);
  });
});

describe("ADR-003 review fixes: content facts in the store", () => {
  it("ADR-003 review F6 (PRD-001.R62): Markdown is the caller's media type, not a fixed extension set", async () => {
    const store = new FactStore({ root: await freshDir("markdown"), maxContentBytes: BOUND, git: scratch.git });
    const text = "---\nsensitive: true\n---\n#private\n";
    const reader = counted(text);
    const entry = (rel: string, markdown: boolean): FactsEntry => ({
      kind: "file",
      rel,
      stat: stat({ size: BigInt(utf8(text).length) }),
      markdown,
      read: reader.read,
    });
    const mdx = (await store.facts([entry("n.mdx", true)])).facts[0];
    expect(mdx?.properties).toEqual(new Map([["sensitive", true]]));
    expect(mdx?.tags).toEqual(new Set(["private"]));
    const md = (await store.facts([entry("n.md", false)])).facts[0];
    expect(md?.properties).toEqual(new Map());
    expect(md?.tags).toEqual(new Set());
    // A cached entry is reused only for the same media-type answer.
    const flipped = (await store.facts([entry("n.md", true)])).facts[0];
    expect(flipped?.tags).toEqual(new Set(["private"]));
    expect(reader.count()).toBe(3);
  });

  it.each([
    ["mtimeNs", 2],
    ["ctimeNs", 2],
    ["neither", 1],
  ] as const)(
    "ADR-003 review F9 (AC-19): content whose %s is under 2 s before the read is not cached",
    async (recent, reads) => {
      const now = 1_000_000n * SECOND;
      const store = new FactStore({ root: await freshDir(`racy-${recent}`), maxContentBytes: BOUND, git: scratch.git, now: () => now });
      const reader = counted("---\nk: v\n---\n");
      const old = now - 3n * SECOND;
      const fresh = now - SECOND;
      const entry: FactsEntry = {
        kind: "file",
        rel: "a.md",
        stat: stat({ size: 13n, mtimeNs: recent === "mtimeNs" ? fresh : old, ctimeNs: recent === "ctimeNs" ? fresh : old }),
        markdown: true,
        read: reader.read,
      };
      const first = await store.facts([entry]);
      await store.facts([entry]);
      expect(first.facts[0]?.properties).toEqual(new Map([["k", "v"]]));
      expect(reader.count()).toBe(reads);
    },
  );

  it("ADR-003 review F10 (AC-19): bytes shorter or longer than the stat size give unknown facts and are not cached", async () => {
    const store = new FactStore({ root: await freshDir("short"), maxContentBytes: BOUND, git: scratch.git });
    const prefix = `${"x".repeat(50)}\n`;
    const reader = counted(prefix);
    const entry: FactsEntry = { kind: "file", rel: "a.md", stat: stat({ size: 60n }), markdown: true, read: reader.read };
    const first = (await store.facts([entry])).facts[0];
    await store.facts([entry]);
    expect(first?.properties).toBe("unknown");
    expect(first?.tags).toBe("unknown");
    expect(reader.count()).toBe(2);
    const longer = await store.facts([{ ...entry, rel: "b.md", stat: stat({ size: 10n }) }]);
    expect(longer.facts[0]?.tags).toBe("unknown");
    // A file that is not Markdown has no properties or tags whatever its bytes.
    const binary = await store.facts([{ ...entry, rel: "c.pdf", markdown: false }]);
    expect(binary.facts[0]?.properties).toEqual(new Map());
    expect(binary.facts[0]?.encrypted).toBe(false);
  });
});

describe("ADR-003 review fixes: coverage", () => {
  it("ADR-003 review F3 (AC-5): no repository but a .gitattributes under the root naming git-crypt leaves coverage unknown", async () => {
    const dir = await freshDir("copy");
    await mkdir(join(dir, "notes", "secret"), { recursive: true });
    await writeFile(join(dir, "notes", ".gitattributes"), "secret/** filter=git-crypt diff=git-crypt\n");
    const store = new FactStore({ root: dir, maxContentBytes: BOUND, git: scratch.git });
    const result = await store.coverage(["notes/secret/a.md", "b.md"]);
    expect(result.covered).toEqual(
      new Map([
        ["notes/secret/a.md", undefined],
        ["b.md", undefined],
      ]),
    );
    expect(result.probeError).toBe("no git repository found, but notes/.gitattributes mentions git-crypt: coverage is unknown");
    expect(await store.probe()).toBe(result.probeError);
  });

  it("ADR-003 review F3 (AC-5): without a repository, a .gitattributes in a dot folder is skipped, as the resolver skips it", async () => {
    const dir = await freshDir("copy-dot");
    await mkdir(join(dir, ".obsidian"), { recursive: true });
    await writeFile(join(dir, ".obsidian", ".gitattributes"), "* filter=git-crypt\n");
    await writeFile(join(dir, ".gitattributes"), "*.bin filter=lfs\n");
    const store = new FactStore({ root: dir, maxContentBytes: BOUND, git: scratch.git });
    expect(await store.coverage(["a.md"])).toEqual({ covered: new Map([["a.md", false]]), probeError: undefined });
    expect(await store.probe()).toBeUndefined();
  });

  it("TASK-027 AC-1 (PRD-001.R55): without a repository, a .gitattributes in a folder that is a dot name once ignorables drop is skipped", async () => {
    const dir = await freshDir("copy-dot-skeleton");
    await mkdir(join(dir, "\u200B.obsidian"), { recursive: true });
    await writeFile(join(dir, "\u200B.obsidian", ".gitattributes"), "* filter=git-crypt\n");
    const store = new FactStore({ root: dir, maxContentBytes: BOUND, git: scratch.git });
    expect(await store.coverage(["a.md"])).toEqual({ covered: new Map([["a.md", false]]), probeError: undefined });
    expect(await store.probe()).toBeUndefined();
  });

  it("TASK-006 AC-2 (PRD-001.R2): without a repository, a .gitattributes in a folder with a refused name is never read, as the resolver never walks it", async () => {
    const dir = await freshDir("copy-refused");
    for (const folder of ["CON", "a:b", "PROGRA~1"]) {
      await mkdir(join(dir, folder), { recursive: true });
      await writeFile(join(dir, folder, ".gitattributes"), "* filter=git-crypt\n");
    }
    const store = new FactStore({ root: dir, maxContentBytes: BOUND, git: scratch.git });
    expect(await store.coverage(["a.md"])).toEqual({ covered: new Map([["a.md", false]]), probeError: undefined });
    expect(await store.probe()).toBeUndefined();
  });

  it("ADR-003 review F9 (AC-19): coverage is not cached while an attribute file is under 2 s old", async () => {
    const top = await freshDir("racy-attributes");
    git(top, "init", "-q");
    await writeFile(join(top, ".gitattributes"), "a.md filter=lfs\n");
    const written = (await lstat(join(top, ".gitattributes"), { bigint: true })).mtimeNs;
    const probes = async (now: bigint): Promise<number> => {
      const store = new FactStore({ root: top, maxContentBytes: BOUND, git: scratch.git, now: () => now });
      const before = (await calls()).filter((call) => call === "check-attr").length;
      await store.coverage(["a.md"]);
      await store.coverage(["a.md"]);
      return (await calls()).filter((call) => call === "check-attr").length - before;
    };
    expect(await probes(written + SECOND)).toBe(2);
    expect(await probes(written + 3600n * SECOND)).toBe(1);
  });

  it("ADR-003 review F11 (AC-19): a changed config or core.attributesFile invalidates coverage", async () => {
    const top = await freshDir("attributes-file");
    git(top, "init", "-q");
    const store = new FactStore({ root: top, maxContentBytes: BOUND, git: scratch.git, now: later });
    const covered = async (): Promise<Tri> => (await store.coverage(["a.md"])).covered.get("a.md");
    expect(await covered()).toBe(false);
    const attributes = join(scratch.dir, "local-attributes");
    await writeFile(attributes, "a.md filter=git-crypt\n");
    git(top, "config", "core.attributesFile", attributes);
    expect(await covered()).toBe(true);
    await writeFile(attributes, "a.md filter=lfs\n");
    expect(await covered()).toBe(false);
  });

  it("ADR-003 review F11 (AC-19): a changed index invalidates coverage read from a .gitattributes only in the index", async () => {
    const top = await freshDir("index");
    git(top, "init", "-q");
    await writeFile(join(top, ".gitattributes"), "a.md filter=git-crypt\n");
    git(top, "add", ".gitattributes");
    await rm(join(top, ".gitattributes"));
    const store = new FactStore({ root: top, maxContentBytes: BOUND, git: scratch.git, now: later });
    const covered = async (): Promise<Tri> => (await store.coverage(["a.md"])).covered.get("a.md");
    expect(await covered()).toBe(true);
    git(top, "rm", "--cached", "-q", ".gitattributes");
    expect(await covered()).toBe(false);
  });

  it("ADR-003 review s5b N1: frontmatter over the bound is unknown and not parsed", () => {
    const line = (i: number) => `k${String(i)}: [a${String(i)}, b, c]\n`;
    let yaml = "";
    for (let i = 0; yaml.length <= MAX_FRONTMATTER_BYTES; i++) yaml += line(i);
    const over = utf8(`---\nsensitive: true\n${yaml}---\nbody\n`);
    const facts = contentFacts(over, true, 16 * 1024 * 1024);
    // Not parsed: four times the frontmatter must cost no more than a linear scan. CPU time, so a busy host does not fail it.
    const big = utf8(`---\nsensitive: true\n${yaml.repeat(4)}---\nbody\n`);
    const { large, ratio } = scaling("oversized frontmatter", (scale) => contentFacts(scale === 1 ? over : big, true, 16 * 1024 * 1024));
    expect(ratio, "ratio of 4n to n").toBeLessThan(LINEAR_RATIO);
    expect(large, "CPU ms at 4n").toBeLessThan(1000);
    expect(facts.properties).toBe("unknown");
    expect(facts.tags).toBe("unknown");
    expect(note(`---\n${line(0)}---\n`).properties).not.toBe("unknown");
  });

  it("TASK-027 AC-4 (ADR-003 cap): the worst frontmatter shapes at the bound parse well inside the request budget", () => {
    /** Lines from `line` up to `bytes` UTF-8 bytes of frontmatter. */
    const fill = (bytes: number, line: (i: number) => string, head = ""): string => {
      let yaml = head;
      for (let i = 0; ; i++) {
        const next = line(i);
        if (Buffer.byteLength(yaml + next, "utf8") > bytes) return yaml;
        yaml += next;
      }
    };
    const shapes: Record<string, string> = {
      keys: fill(MAX_FRONTMATTER_BYTES, (i) => `k${String(i)}: 1\n`),
      shortKeys: fill(MAX_FRONTMATTER_BYTES, (i) => `${i.toString(36)}: 1\n`),
      anchors: fill(MAX_FRONTMATTER_BYTES, (i) => `k${String(i)}: &a${String(i)} v\n`),
      aliases: fill(MAX_FRONTMATTER_BYTES, (i) => `k${String(i)}: *x\n`, "a: &x v\n"),
      nestedKeys: fill(MAX_FRONTMATTER_BYTES, (i) => `  k${String(i)}: 1\n`, "k:\n"),
      flowMap: `k: {${fill(MAX_FRONTMATTER_BYTES - 8, (i) => `k${String(i)}: 1, `)}}`,
    };
    expect(MAX_FRONTMATTER_BYTES).toBe(8 * 1024);
    for (const [name, yaml] of Object.entries(shapes)) {
      expect(Buffer.byteLength(yaml, "utf8"), name).toBeLessThanOrEqual(MAX_FRONTMATTER_BYTES);
      expect(Buffer.byteLength(yaml, "utf8"), name).toBeGreaterThan(MAX_FRONTMATTER_BYTES - 64);
      const bytes = utf8(`---\n${yaml}\n---\nbody\n`);
      contentFacts(bytes, true, 1 << 20);
      // Measured under 30 ms on the development host; a generous CPU budget, so a loaded CI host does not fail it.
      expect(cpuTime(() => contentFacts(bytes, true, 1 << 20)), `${name}: CPU ms`).toBeLessThan(250);
    }
  });

  it("ADR-003 codex F27 (ADR-003 cap): the frontmatter bound counts UTF-8 bytes, not UTF-16 units", () => {
    // A block of exactly `bytes` UTF-8 bytes, mostly "é" (one UTF-16 unit, two bytes).
    const block = (bytes: number): string => {
      const rest = bytes - 'sensitive: true\nx: ""'.length;
      return `sensitive: true\nx: "${"é".repeat(Math.floor(rest / 2))}${rest % 2 === 1 ? "a" : ""}"`;
    };
    const at = (bytes: number) => contentFacts(utf8(`---\n${block(bytes)}\n---\nbody\n`), true, 1 << 24);
    expect(new TextEncoder().encode(block(MAX_FRONTMATTER_BYTES)).length).toBe(MAX_FRONTMATTER_BYTES);
    expect(block(MAX_FRONTMATTER_BYTES + 1).length).toBeLessThan(MAX_FRONTMATTER_BYTES);
    expect(at(MAX_FRONTMATTER_BYTES).properties).not.toBe("unknown");
    expect(at(MAX_FRONTMATTER_BYTES + 1).properties).toBe("unknown");
    expect(at(MAX_FRONTMATTER_BYTES + 1).tags).toBe("unknown");
  });

  it("ADR-003 codex F5 (ADR-003 facts): a YAML merge key anywhere makes properties and tags unknown", () => {
    for (const yaml of ["base: &b {sensitive: true}\n<<: *b\n", "a: &b {x: 1}\nc:\n  <<: *b\n", "<<: {tags: [secret]}\n"]) {
      const facts = note(`---\n${yaml}---\nbody\n`);
      expect(facts.properties).toBe("unknown");
      expect(facts.tags).toBe("unknown");
    }
    expect(note("---\nkey: \"<<\"\n---\n").properties).not.toBe("unknown");
  });

  it("ADR-003 codex final recheck A1 (ADR-003 facts): an alias or non-scalar key at any depth makes properties and tags unknown", () => {
    for (const yaml of ["k: &m <<\nc:\n  *m : {tags: [secret]}\n", "k: &m x\nc:\n  *m : 1\n", "c:\n  ? [a, b]\n  : 1\n"]) {
      const facts = note(`---\n${yaml}---\nbody\n`);
      expect(facts.properties).toBe("unknown");
      expect(facts.tags).toBe("unknown");
    }
    expect(note("---\nk: &m x\nc:\n  d: *m\n---\n").properties).not.toBe("unknown");
  });
});

describe("ADR-003 codex fixes: the fact store", () => {
  it("ADR-003 codex F4 (AC-5, AC-19): a vault that becomes a git-crypt repository is covered without a restart", async () => {
    const dir = await freshDir("becomes-repo");
    await mkdir(join(dir, "secret"), { recursive: true });
    const store = new FactStore({ root: dir, maxContentBytes: BOUND, git: scratch.git, now: later });
    expect((await store.coverage(["secret/a.md"])).covered.get("secret/a.md")).toBe(false);
    git(dir, "init", "-q");
    await writeFile(join(dir, ".gitattributes"), "secret/** filter=git-crypt\n");
    expect(await store.coverage(["secret/a.md"])).toEqual({ covered: new Map([["secret/a.md", true]]), probeError: undefined });
  });

  it("ADR-003 codex F4 (AC-5, AC-19): a .gitattributes mentioning git-crypt added outside a repository makes coverage unknown", async () => {
    const dir = await freshDir("gains-mention");
    await mkdir(join(dir, "notes", "secret"), { recursive: true });
    await writeFile(join(dir, "notes", ".gitattributes"), "*.bin filter=lfs\n");
    const store = new FactStore({ root: dir, maxContentBytes: BOUND, git: scratch.git, now: later });
    expect((await store.coverage(["notes/secret/a.md"])).covered.get("notes/secret/a.md")).toBe(false);
    // A new file in a folder above the probed path.
    await writeFile(join(dir, "notes", "secret", ".gitattributes"), "* filter=git-crypt\n");
    const nested = await store.coverage(["notes/secret/a.md"]);
    expect(nested.covered.get("notes/secret/a.md")).toBeUndefined();
    expect(nested.probeError).toMatch(/notes\/secret\/\.gitattributes mentions git-crypt/u);
  });

  it("ADR-003 codex F4 (AC-5): an edit to a .gitattributes the walk read is seen", async () => {
    const dir = await freshDir("edits-mention");
    await writeFile(join(dir, ".gitattributes"), "*.bin filter=lfs\n");
    const store = new FactStore({ root: dir, maxContentBytes: BOUND, git: scratch.git, now: later });
    expect((await store.coverage(["a.md"])).probeError).toBeUndefined();
    await writeFile(join(dir, ".gitattributes"), "*.md filter=git-crypt diff=git-crypt\n");
    expect((await store.coverage(["a.md"])).covered.get("a.md")).toBeUndefined();
  });

  it("ADR-003 codex F28 (AC-5): a .gitattributes over 1 MiB is not read and, outside a repository, counts as a mention", async () => {
    const dir = await freshDir("huge-attributes");
    await writeFile(join(dir, ".gitattributes"), "#".repeat(1024 * 1024 + 1));
    const store = new FactStore({ root: dir, maxContentBytes: BOUND, git: scratch.git, now: later });
    const result = await store.coverage(["a.md"]);
    expect(result.covered.get("a.md")).toBeUndefined();
    expect(result.probeError).toMatch(/\.gitattributes mentions git-crypt/u);
  });

  it("ADR-003 codex F28 (AC-19): a probe touching more attribute files than the bound tracks none and caches nothing", async () => {
    const top = await freshDir("many-attributes");
    git(top, "init", "-q");
    const rels = ["a/b/c/d/x.md", "e/f/g/h/y.md"];
    const store = new FactStore({ root: top, maxContentBytes: BOUND, maxEntries: 4, git: scratch.git, now: later });
    expect((await store.coverage(rels)).covered).toEqual(new Map(rels.map((rel) => [rel, false])));
    expect(store.size.attributes).toBeLessThanOrEqual(4);
    expect(store.size.coverage).toBe(0);
  });

  it("ADR-003 codex F3 (p2.8, AC-19): cached content facts are bounded by the summed size of their files", async () => {
    const store = new FactStore({ root: await freshDir("byte-budget"), maxContentBytes: BOUND, maxCachedBytes: 25, git: scratch.git, now: later });
    const entry = (i: number, size = 10): FactsEntry => ({
      kind: "file",
      rel: `${String(i)}.md`,
      stat: stat({ size: BigInt(size), ino: BigInt(i) }),
      markdown: true,
      read: () => Promise.resolve(new Uint8Array(size)),
    });
    await store.facts([entry(0), entry(1), entry(2), entry(3)]);
    expect(store.size.content).toBe(2);
    // A file over the whole budget is not cached and evicts nothing.
    await store.facts([entry(4, 26)]);
    expect(store.size.content).toBe(2);
  });

  it.each([
    ["an empty list", `a: [${"[],".repeat(2000)}]`],
    ["an empty map", `a: [${"{},".repeat(2000)}]`],
    ["a tag its seen form makes 18 times as long", `tags: ${"\uFDFA".repeat(1300)}`],
    ["a key without a value", Array.from({ length: 1200 }, (_, i) => `k${i.toString(36)}:`).join("\n")],
  ])("TASK-041 (PRD-001.R52): cached facts count what they hold in memory, not only their file: %s per few bytes", async (_name, yaml) => {
    const text = `---\n${yaml}\n---\n`;
    const size = utf8(text).length;
    // Ten files fit by size alone; their facts take about ten times as much.
    const store = new FactStore({ root: await freshDir("facts-budget"), maxContentBytes: 64 * 1024, maxCachedBytes: 10 * size, git: scratch.git, now: later });
    const entries = Array.from({ length: 10 }, (_, i): FactsEntry => ({
      kind: "file",
      rel: `${String(i)}.md`,
      stat: stat({ size: BigInt(size), ino: BigInt(i) }),
      markdown: true,
      read: () => Promise.resolve(utf8(text)),
    }));
    const { facts } = await store.facts(entries);
    expect(facts[0]?.properties).not.toBe("unknown");
    expect(store.size.content).toBeLessThanOrEqual(2);
  });
});

describe("TASK-020: the risk of writing at a git-crypt path", () => {
  const SECRET = "secret/a.md";
  const KEYED = "sub/x.key";
  const PLAIN = "notes/b.md";

  async function repo(name: string): Promise<string> {
    const top = await freshDir(name);
    git(top, "init", "-q");
    await writeFile(join(top, ".gitattributes"), "secret/** filter=git-crypt\n*.key filter=git-crypt-other\n*.bin filter=lfs\n");
    return top;
  }

  const store = (root: string, now: () => bigint = later, gitPath = scratch.git): FactStore =>
    new FactStore({ root, maxContentBytes: BOUND, git: gitPath, now });

  const configReads = async (): Promise<number> => (await calls()).filter((call) => call === "config").length;

  it("TASK-020 AC-1: a covered path is at risk while its filter's required setting is unset, false or no boolean", async () => {
    const top = await repo("risk-unset");
    expect(Object.fromEntries(await store(top).writeRisk([SECRET, KEYED, PLAIN, "x.bin"]))).toEqual({
      [SECRET]: "unrequired",
      [KEYED]: "unrequired",
      [PLAIN]: "none",
      "x.bin": "none",
    });
    for (const value of ["false", "no", "off", "0", "maybe", "2", ""]) {
      git(top, "config", "filter.git-crypt.required", value);
      expect((await store(top).writeRisk([SECRET])).get(SECRET), JSON.stringify(value)).toBe(value === "2" ? "required" : "unrequired");
    }
  });

  it("TASK-020 AC-2: git's boolean spellings of true lift the risk, each filter by its own setting", async () => {
    const top = await repo("risk-set");
    for (const value of ["true", "yes", "on", "1", "TRUE"]) {
      git(top, "config", "filter.git-crypt.required", value);
      expect(Object.fromEntries(await store(top).writeRisk([SECRET, KEYED, PLAIN])), value).toEqual({
        [SECRET]: "required",
        [KEYED]: "unrequired",
        [PLAIN]: "none",
      });
    }
    git(top, "config", "filter.git-crypt-other.required", "true");
    expect((await store(top).writeRisk([KEYED])).get(KEYED)).toBe("required");
  });

  it("TASK-020 AC-1: a failing git config read is told from an unset one, leaves the path at risk and is asked again", async () => {
    const top = await repo("risk-git-error");
    git(top, "config", "filter.git-crypt.required", "true");
    const failing = join(top, "git-failing");
    await writeFile(failing, `#!/bin/sh\nif [ "$2" = "--type=bool" ]; then exit 3; fi\nexec '${scratch.git}' "$@"\n`);
    await chmod(failing, 0o755);
    const facts = store(top, later, failing);
    expect((await facts.writeRisk([SECRET])).get(SECRET)).toBe("unreadable");
    await rm(failing);
    await writeFile(failing, `#!/bin/sh\nexec '${scratch.git}' "$@"\n`);
    await chmod(failing, 0o755);
    expect((await facts.writeRisk([SECRET])).get(SECRET)).toBe("required");
  });

  it("TASK-020 AC-4: the setting is read on every call that has a covered path, once per filter, and never otherwise", async () => {
    const top = await repo("risk-fresh");
    git(top, "config", "filter.git-crypt.required", "true");
    const facts = store(top);
    const before = await configReads();
    expect((await facts.writeRisk([SECRET, "secret/other.md"])).get("secret/other.md")).toBe("required");
    // Discovery reads core.attributesFile; two paths under one filter read its setting once.
    expect((await configReads()) - before).toBe(2);
    await facts.writeRisk([SECRET]);
    await facts.writeRisk([SECRET, KEYED]);
    expect((await configReads()) - before).toBe(5);
    await facts.writeRisk([PLAIN, "x.bin"]);
    await facts.coverage([SECRET]);
    expect((await configReads()) - before).toBe(5);
  });

  it("TASK-020 AC-4: a change to the main config is seen on the next call", async () => {
    const top = await repo("risk-main-config");
    const facts = store(top);
    for (const [value, risk] of [["true", "required"], ["false", "unrequired"], ["true", "required"]] as const) {
      git(top, "config", "filter.git-crypt.required", value);
      expect((await facts.writeRisk([SECRET])).get(SECRET), value).toBe(risk);
    }
    git(top, "config", "--unset", "filter.git-crypt.required");
    expect((await facts.writeRisk([SECRET])).get(SECRET)).toBe("unrequired");
  });

  it("TASK-020 AC-4: a change only in an included or per-worktree config file is seen on the next call", async () => {
    const top = await repo("risk-included");
    git(top, "config", "filter.git-crypt.required", "true");
    const included = join(top, ".git", "extra.config");
    await writeFile(included, "");
    git(top, "config", "include.path", "extra.config");
    const main = await readFile(join(top, ".git", "config"), "utf8");
    const facts = store(top);
    expect((await facts.writeRisk([SECRET])).get(SECRET)).toBe("required");
    await writeFile(included, "[filter \"git-crypt\"]\n\trequired = false\n");
    expect((await facts.writeRisk([SECRET])).get(SECRET)).toBe("unrequired");
    await writeFile(included, "");
    expect((await facts.writeRisk([SECRET])).get(SECRET)).toBe("required");
    const worktree = join(top, ".git", "config.worktree");
    git(top, "config", "extensions.worktreeConfig", "true");
    const withExtension = await readFile(join(top, ".git", "config"), "utf8");
    expect((await facts.writeRisk([SECRET])).get(SECRET)).toBe("required");
    await writeFile(worktree, "[filter \"git-crypt\"]\n\trequired = false\n");
    expect((await facts.writeRisk([SECRET])).get(SECRET)).toBe("unrequired");
    // The main config held `required = true` throughout.
    expect(main).toContain("required = true");
    expect(await readFile(join(top, ".git", "config"), "utf8")).toBe(withExtension);
  });

  it("TASK-020 AC-5: unknown coverage is an unknown risk", async () => {
    const gitlink = await freshDir("risk-gitlink");
    await writeFile(join(gitlink, ".git"), `gitdir: ${join(scratch.dir, "missing-gitdir")}\n`);
    expect((await store(gitlink).writeRisk(["a.md"])).get("a.md")).toBe("unknown");
    const copied = await freshDir("risk-no-repo-mention");
    await writeFile(join(copied, ".gitattributes"), "secret/** filter=git-crypt\n");
    expect(Object.fromEntries(await store(copied).writeRisk([SECRET, PLAIN]))).toEqual({ [SECRET]: "unknown", [PLAIN]: "unknown" });
  });

  it("TASK-020 AC-5: without a git binary, a vault in no repository has no risk and one with a .git entry is unknown", async () => {
    const missing = join(scratch.dir, "no-such-git");
    const plain = await freshDir("risk-no-git-plain");
    const before = (await calls()).length;
    expect(Object.fromEntries(await store(plain, later, missing).writeRisk([SECRET, PLAIN]))).toEqual({ [SECRET]: "none", [PLAIN]: "none" });
    // With git present it is not run either: no `.git` entry from the root up settles it.
    expect((await store(plain).writeRisk([PLAIN])).get(PLAIN)).toBe("none");
    expect((await calls()).length).toBe(before);
    expect((await store(await repo("risk-no-git"), later, missing).writeRisk([PLAIN])).get(PLAIN)).toBe("unknown");
    // A `.git` file (a gitlink) or one in a folder above counts as an entry.
    const linked = await freshDir("risk-no-git-link");
    await writeFile(join(linked, ".git"), "gitdir: elsewhere\n");
    expect((await store(linked, later, missing).writeRisk([PLAIN])).get(PLAIN)).toBe("unknown");
    const below = join(await repo("risk-no-git-above"), "vault");
    await mkdir(below);
    expect((await store(below, later, missing).writeRisk([PLAIN])).get(PLAIN)).toBe("unknown");
    // A copy without its repository whose .gitattributes names git-crypt stays unknown.
    await writeFile(join(plain, ".gitattributes"), "secret/** filter=git-crypt\n");
    expect((await store(plain, later, missing).writeRisk([PLAIN])).get(PLAIN)).toBe("unknown");
  });

  it("TASK-020 AC-5: a path inside a repository nested under the root is unknown, whatever the outer repository says", async () => {
    // Review P1: the inner repository covers the path and does not require its filter; the outer one does.
    const top = await repo("risk-nested");
    git(top, "config", "filter.git-crypt.required", "true");
    await mkdir(join(top, "sub", "deep"), { recursive: true });
    git(join(top, "sub"), "init", "-q");
    await writeFile(join(top, "sub", ".gitattributes"), "*.md filter=git-crypt\n");
    expect(Object.fromEntries(await store(top).writeRisk(["sub/x.md", "sub/deep/y.md", "sub.md", SECRET, PLAIN]))).toEqual({
      "sub/x.md": "unknown",
      "sub/deep/y.md": "unknown",
      "sub.md": "none",
      [SECRET]: "required",
      [PLAIN]: "none",
    });
    // Review P2: coverage only in the inner repository's info/attributes, which the outer probe never reads.
    const inner = await repo("risk-nested-info");
    await mkdir(join(inner, "sub"));
    git(join(inner, "sub"), "init", "-q");
    await writeFile(join(inner, "sub", ".git", "info", "attributes"), "*.md filter=git-crypt\n");
    expect((await store(inner).writeRisk(["sub/x.md"])).get("sub/x.md")).toBe("unknown");
    // Review P2b: a submodule, whose `.git` is a file naming a git dir elsewhere.
    const linked = await repo("risk-nested-gitlink");
    const elsewhere = await freshDir("risk-nested-gitdir");
    git(elsewhere, "init", "-q");
    await mkdir(join(linked, "sub"));
    await writeFile(join(linked, "sub", ".git"), `gitdir: ${join(elsewhere, ".git")}\n`);
    expect((await store(linked).writeRisk(["sub/x.md"])).get("sub/x.md")).toBe("unknown");
    // Nested under a vault that is in no repository itself, with no git to ask.
    const plain = await freshDir("risk-nested-plain");
    await mkdir(join(plain, "sub", ".git"), { recursive: true });
    expect(Object.fromEntries(await store(plain, later, join(scratch.dir, "no-such-git")).writeRisk(["sub/x.md", "x.md"]))).toEqual({
      "sub/x.md": "unknown",
      "x.md": "none",
    });
  });

  it("TASK-030 AC-2: a conditional include is read as git reads it, and a change in its file is seen on the next call", async () => {
    const top = await repo("risk-includeif");
    git(top, "config", "filter.git-crypt.required", "true");
    const matching = join(top, ".git", "cond.config");
    const other = join(top, ".git", "other.config");
    await writeFile(matching, "");
    await writeFile(other, "[filter \"git-crypt\"]\n\trequired = false\n");
    git(top, "config", `includeIf.gitdir:**/${basename(top)}/.path`, "cond.config");
    git(top, "config", "includeIf.gitdir:**/no-such-repository/.path", "other.config");
    const facts = store(top);
    // The include whose condition fails is not read.
    expect(Object.fromEntries(await facts.writeRisk([SECRET, PLAIN]))).toEqual({ [SECRET]: "required", [PLAIN]: "none" });
    await writeFile(matching, "[filter \"git-crypt\"]\n\trequired = false\n");
    expect((await facts.writeRisk([SECRET])).get(SECRET)).toBe("unrequired");
    await writeFile(join(top, ".git", "extra-attributes"), "*.md filter=git-crypt\n");
    await writeFile(matching, `[core]\n\tattributesFile = ${join(top, ".git", "extra-attributes")}\n`);
    // The main config never changed, so only a fresh probe sees the attributes file.
    expect(Object.fromEntries(await facts.writeRisk([SECRET, PLAIN]))).toEqual({ [SECRET]: "required", [PLAIN]: "required" });
  });

  it("TASK-020 AC-4: coverage is probed on every call, so core.attributesFile set through an included config is seen", async () => {
    // Review P4: the coverage cache is keyed on the main config, which this change leaves alone.
    const top = await repo("risk-fresh-coverage");
    const included = join(top, ".git", "extra.config");
    await writeFile(included, "");
    git(top, "config", "include.path", "extra.config");
    await writeFile(join(top, ".git", "extra-attributes"), "*.md filter=git-crypt\n");
    const facts = store(top);
    const probes = async (): Promise<number> => (await calls()).filter((call) => call === "check-attr").length;
    const before = await probes();
    expect((await facts.writeRisk([PLAIN])).get(PLAIN)).toBe("none");
    expect((await facts.writeRisk([PLAIN])).get(PLAIN)).toBe("none");
    expect((await probes()) - before).toBe(2);
    expect(facts.size.coverage).toBe(0);
    await writeFile(included, `[core]\n\tattributesFile = ${join(top, ".git", "extra-attributes")}\n`);
    expect((await facts.writeRisk([PLAIN])).get(PLAIN)).toBe("unrequired");
    // Reads keep the cache: a second coverage call for the same path runs no probe.
    await facts.coverage([SECRET]);
    const cached = await probes();
    await facts.coverage([SECRET]);
    expect((await probes()) - cached).toBe(0);
  });

  it("TASK-020 AC-6: a vault outside any repository has no risk, and coverage answers as before", async () => {
    const plain = store(await freshDir("risk-plain"));
    expect(Object.fromEntries(await plain.writeRisk([SECRET, PLAIN]))).toEqual({ [SECRET]: "none", [PLAIN]: "none" });
    expect(await plain.writeRisk([])).toEqual(new Map());
    const top = await repo("risk-coverage");
    expect((await store(top).coverage([SECRET, KEYED, PLAIN, "x.bin"])).covered).toEqual(
      new Map([
        [SECRET, true],
        [KEYED, true],
        [PLAIN, false],
        ["x.bin", false],
      ]),
    );
  });
});

describe("TASK-022: both ends of a move or delete, as git sees them", () => {
  const TRASHED = ".trash/20261220T000000Z-00000000/secret/a.md";

  async function repo(name: string, attributes = "secret/** filter=git-crypt\n"): Promise<string> {
    const top = await freshDir(name);
    git(top, "init", "-q");
    await writeFile(join(top, ".gitattributes"), attributes);
    return top;
  }

  const store = (root: string, gitPath = scratch.git): FactStore => new FactStore({ root, maxContentBytes: BOUND, git: gitPath, now: later });

  it("TASK-022 AC-1: a covered path is told from an uncovered one whatever its required setting", async () => {
    const top = await repo("ends-required");
    const ends = ["secret/a.md", "notes/a.md"];
    expect(Object.fromEntries(await store(top).writeRisk(ends))).toEqual({ "secret/a.md": "unrequired", "notes/a.md": "none" });
    git(top, "config", "filter.git-crypt.required", "true");
    expect(Object.fromEntries(await store(top).writeRisk(ends))).toEqual({ "secret/a.md": "required", "notes/a.md": "none" });
  });

  it("TASK-022 AC-2: a trash path is covered only when the attributes cover .trash/, and the answer is fresh", async () => {
    const top = await repo("ends-trash");
    const facts = store(top);
    expect((await facts.writeRisk([TRASHED])).get(TRASHED)).toBe("none");
    await writeFile(join(top, ".gitattributes"), "secret/** filter=git-crypt\n.trash/** filter=git-crypt\n");
    expect((await facts.writeRisk([TRASHED])).get(TRASHED)).toBe("unrequired");
    // A pattern with no anchor covers the trashed copy as it did the note.
    await writeFile(join(top, ".gitattributes"), "a.md filter=git-crypt\n");
    expect((await facts.writeRisk([TRASHED])).get(TRASHED)).toBe("unrequired");
  });

  it("TASK-022 AC-2: ignored paths are those git leaves out of a commit, asked on every call", async () => {
    const top = await repo("ends-ignored");
    const facts = store(top);
    const other = ".trash/20261220T000000Z-00000000/notes/b.md";
    expect(await facts.ignored([TRASHED, other])).toEqual(new Set());
    await writeFile(join(top, ".gitignore"), ".trash/\n");
    expect(await facts.ignored([TRASHED, other, "notes/b.md"])).toEqual(new Set([TRASHED, other]));
    await writeFile(join(top, ".gitignore"), ".trash/**/a.md\n");
    expect(await facts.ignored([TRASHED, other])).toEqual(new Set([TRASHED]));
    await writeFile(join(top, ".gitignore"), "");
    await writeFile(join(top, ".git", "info", "exclude"), ".trash/\n");
    expect(await facts.ignored([TRASHED])).toEqual(new Set([TRASHED]));
    expect(await facts.ignored([])).toEqual(new Set());
  });

  it("TASK-030 AC-3: a repository-local core.excludesFile, set directly or by a conditional include, ignores paths, asked on every call", async () => {
    const top = await repo("ends-excludes-file");
    const facts = store(top);
    const excludes = join(top, ".git", "local-excludes");
    await writeFile(excludes, ".trash/\n");
    expect(await facts.ignored([TRASHED])).toEqual(new Set());
    git(top, "config", "core.excludesFile", excludes);
    expect(await facts.ignored([TRASHED, "notes/b.md"])).toEqual(new Set([TRASHED]));
    await writeFile(excludes, "");
    expect(await facts.ignored([TRASHED])).toEqual(new Set());
    git(top, "config", "--unset", "core.excludesFile");
    await writeFile(excludes, ".trash/\n");
    await writeFile(join(top, ".git", "cond.config"), `[core]\n\texcludesFile = ${excludes}\n`);
    git(top, "config", `includeIf.gitdir:**/${basename(top)}/.path`, "cond.config");
    expect(await facts.ignored([TRASHED])).toEqual(new Set([TRASHED]));
  });

  it("TASK-022 AC-2: a negated pattern, or a tracked file, is not ignored", async () => {
    const top = await repo("ends-negated");
    await writeFile(join(top, ".gitignore"), ".trash/**\n!.trash/**/\n!.trash/**/a.md\n");
    expect(await store(top).ignored([TRASHED])).toEqual(new Set());
    await writeFile(join(top, ".gitignore"), "kept/\n");
    await mkdir(join(top, "kept"));
    await writeFile(join(top, "kept", "t.md"), "x");
    git(top, "add", "-f", "kept/t.md");
    expect(await store(top).ignored(["kept/t.md", "kept/new.md"])).toEqual(new Set(["kept/new.md"]));
  });

  it("TASK-022 AC-3: nothing counts as ignored when git fails, when the vault is in no repository, or under a nested repository", async () => {
    const top = await repo("ends-ignore-fails");
    await writeFile(join(top, ".gitignore"), ".trash/\n");
    expect(await store(top, join(scratch.dir, "no-such-git")).ignored([TRASHED])).toEqual(new Set());
    const plain = await freshDir("ends-ignore-plain");
    await writeFile(join(plain, ".gitignore"), ".trash/\n");
    expect(await store(plain).ignored([TRASHED])).toEqual(new Set());
    await mkdir(join(top, ".trash"));
    git(join(top, ".trash"), "init", "-q");
    expect(await store(top).ignored([TRASHED])).toEqual(new Set());
    await expect(store(top).ignored(["../x"])).rejects.toThrow(TypeError);
  });

  it("TASK-022 AC-7: each path's covering filter is named, fresh, and unknown under a nested repository or a failing git", async () => {
    const top = await repo("ends-filter", "secret/** filter=git-crypt\nvault/** filter=git-crypt-other\n*.bin filter=lfs\n");
    const facts = store(top);
    const rels = ["secret/a.md", "vault/a.md", "notes/a.md", "x.bin"];
    expect(Object.fromEntries(await facts.filterOf(rels))).toEqual({ "secret/a.md": "git-crypt", "vault/a.md": "git-crypt-other", "notes/a.md": "", "x.bin": "" });
    await writeFile(join(top, ".gitattributes"), "secret/** filter=git-crypt-other\n");
    expect((await facts.filterOf(["secret/a.md"])).get("secret/a.md")).toBe("git-crypt-other");
    await mkdir(join(top, "vault"));
    git(join(top, "vault"), "init", "-q");
    expect(Object.fromEntries(await facts.filterOf(["vault/a.md", "notes/a.md"]))).toEqual({ "vault/a.md": undefined, "notes/a.md": "" });
    expect((await store(top, join(scratch.dir, "no-such-git")).filterOf(["secret/a.md"])).get("secret/a.md")).toBeUndefined();
    const plain = await freshDir("ends-filter-plain");
    expect((await store(plain, join(scratch.dir, "no-such-git")).filterOf(["secret/a.md"])).get("secret/a.md")).toBe("");
  });

  it("TASK-022 AC-5: a vault in no repository is judged without git", async () => {
    const plain = await freshDir("ends-plain");
    const facts = store(plain, join(scratch.dir, "no-such-git"));
    expect(Object.fromEntries(await facts.writeRisk(["secret/a.md", TRASHED]))).toEqual({ "secret/a.md": "none", [TRASHED]: "none" });
    expect(await facts.ignored([TRASHED])).toEqual(new Set());
  });
});

describe("TASK-026 AC-3: the git-crypt mention scan past PATH_MAX", () => {
  /**
   * Runs `script` in one Node process standing in `dir`, with `s` the folder name and `n` the depth. Past PATH_MAX a shell's `cd`
   * finds its place by reading every parent, the temporary folder included: over 100,000 entries there took a chain past 10 s.
   * `process.chdir` with a relative name asks for no place.
   */
  const relatively = (dir: string, segment: string, depth: number, script: string): void => {
    const setup = `const fs = require("node:fs"); const [s, d] = process.argv.slice(1); const n = Number(d);`;
    execFileSync(process.execPath, ["-e", `${setup} ${script}`, "--", segment, String(depth)], { cwd: dir });
  };
  /** Makes `depth` nested folders named `segment` under `dir`, so no absolute path is ever named; `inner` runs in the deepest. */
  const chain = (dir: string, segment: string, depth: number, inner: string): void => {
    relatively(dir, segment, depth, `for (let i = 0; i < n; i += 1) { fs.mkdirSync(s); process.chdir(s); } ${inner}`);
  };
  /** Removes a chain made by `chain`, however much of it exists, from the deepest folder up. */
  const unchain = (dir: string, segment: string, depth: number): void => {
    relatively(
      dir,
      segment,
      depth,
      `let at = 0; while (at < n && fs.existsSync(s)) { process.chdir(s); at += 1; }
       for (; at > 0; at -= 1) { fs.rmSync(".gitattributes", { force: true }); process.chdir(".."); fs.rmdirSync(s); }`,
    );
  };

  const SEGMENT = "c".repeat(203);
  /**
   * A vault for the enclosing describe with a chain of 20 segments: a path parseRel accepts (4079 bytes), whose absolute form
   * passes PATH_MAX on Linux and macOS. Returns a getter for its path.
   */
  const deepVault = (name: string, inner: string): (() => string) => {
    let dir: string | undefined;
    beforeAll(async () => {
      dir = await freshDir(name);
      chain(dir, SEGMENT, 20, inner);
    });
    afterAll(() => {
      if (dir !== undefined) unchain(dir, SEGMENT, 20);
    });
    return () => {
      if (dir === undefined) throw new Error("the vault is not built yet");
      return dir;
    };
  };

  describe("with a .gitattributes past PATH_MAX", () => {
    const vault = deepVault("past-path-max", `fs.writeFileSync(".gitattributes", "* filter=git-crypt\\n");`);

    it("TASK-026 AC-3: a folder too long to open by name is skipped, as the resolver serves nothing there", async () => {
      const dir = vault();
      expect(Buffer.byteLength(dir) + 1 + 20 * 204 - 1).toBeGreaterThan(4095);
      const store = new FactStore({ root: dir, maxContentBytes: BOUND, git: scratch.git, now: later });
      expect(await store.coverage(["a.md"])).toEqual({ covered: new Map([["a.md", false]]), probeError: undefined });
      expect(await store.probe()).toBeUndefined();
    });
  });

  /** The longest absolute path the kernel stats by name: PATH_MAX less its NUL. */
  const LIMIT = process.platform === "linux" ? 4095 : 1023;
  /**
   * Makes under `dir` a folder whose absolute path is LIMIT - 10 bytes, so `a.md` in it stats by name and `.gitattributes`
   * does not; `inner` runs in it. Returns its vault path and a cleanup that empties it by relative names.
   */
  const windowFolder = (dir: string, inner: string): { readonly rel: string; readonly clean: () => void } => {
    let left = LIMIT - 10 - Buffer.byteLength(dir) - 1;
    const segments: string[] = [];
    // Segments of 200 bytes and a slash, then the remainder.
    for (; left > 201; left -= 201) segments.push("d".repeat(200));
    segments.push("d".repeat(left));
    const rel = segments.join("/");
    expect(Buffer.byteLength(dir) + 1 + Buffer.byteLength(rel)).toBe(LIMIT - 10);
    execFileSync("/bin/sh", ["-c", `cd "$1" && mkdir -p "$2" && cd -P "$2" && ${inner}`, "sh", dir, rel]);
    return { rel, clean: () => execFileSync("/bin/sh", ["-c", `cd -P "$1/$2" && rm -f .gitattributes a.md`, "sh", dir, rel]) };
  };

  it("TASK-031: a .gitattributes too long to read by name, beside a note that is not, counts as a git-crypt mention", async () => {
    const dir = await freshDir("path-max-window");
    const folder = windowFolder(dir, "printf '*.md filter=git-crypt\\n' > .gitattributes && printf x > a.md");
    try {
      const store = new FactStore({ root: dir, maxContentBytes: BOUND, git: scratch.git, now: later });
      const { covered, probeError } = await store.coverage([`${folder.rel}/a.md`]);
      expect(covered.get(`${folder.rel}/a.md`)).toBeUndefined();
      expect(probeError).toMatch(/mentions git-crypt: coverage is unknown$/u);
    } finally {
      folder.clean();
    }
  });

  it("TASK-031: a path asked for in that window, with no .gitattributes there, is answered without rediscovery", async () => {
    const dir = await freshDir("path-max-window-plain");
    const folder = windowFolder(dir, "printf x > a.md");
    try {
      const store = new FactStore({ root: dir, maxContentBytes: BOUND, git: scratch.git, now: later });
      // The note, and one in a missing sibling folder of the same length.
      const asked = [`${folder.rel}/a.md`, `${folder.rel.slice(0, -1)}e/b.md`];
      const none = { covered: new Map(asked.map((rel) => [rel, false])), probeError: undefined };
      expect(await store.coverage(asked)).toEqual(none);
      // A mention above none of the asked paths shows only if the vault is walked again.
      await mkdir(join(dir, "other"));
      await writeFile(join(dir, "other", ".gitattributes"), "* filter=git-crypt\n");
      expect(await store.coverage(asked)).toEqual(none);
    } finally {
      folder.clean();
    }
  });

  describe("with empty folders past PATH_MAX", () => {
    const vault = deepVault("past-path-max-batch", "");

    it("TASK-031: in a vault outside git, a path whose folders are too long to open by name is answered with the rest", async () => {
      const deep = `${Array.from({ length: 20 }, () => SEGMENT).join("/")}/a.md`;
      const store = new FactStore({ root: vault(), maxContentBytes: BOUND, git: scratch.git, now: later });
      expect(await store.coverage(["a.md"])).toEqual({ covered: new Map([["a.md", false]]), probeError: undefined });
      // The scan skips a .gitattributes there, so the freshness check treats it as absent too, rather than failing the batch.
      expect(await store.coverage(["a.md", deep])).toEqual({ covered: new Map([["a.md", false], [deep, false]]), probeError: undefined });
    });
  });
});
