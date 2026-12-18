import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import type { Config, Identity, ToolName } from "../contracts.js";
import { FakeResolver } from "../resolver/testing.js";
import { uploadExtensions } from "../upload/types.js";
import { FileAccess } from "../view/access.js";
import { auditAccess, callerOf, explain, formatAudit, formatExplanation, type Inspection } from "./explain.js";
import { FactStore } from "./facts.js";
import { ISSUER, fixtureConfig, fixtureFiles } from "./testing.js";
import { TypeVault } from "./vault.js";

const owner: Identity = { issuer: ISSUER, subject: "", email: "alice@example.com" };
const assistant: Identity = { issuer: ISSUER, subject: "assistant-1" };

let root: string;
let config: Config;

beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "explain-")));
  config = fixtureConfig(root);
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

/** The server's vault over the fixture files and the server's FactStore over an empty root (nothing git-crypt covered). */
function inspection(allFacts: boolean): Inspection {
  return {
    vault: new TypeVault(config, new FakeResolver(fixtureFiles())),
    access: new FileAccess({
      rules: config.access,
      source: new FactStore({ root, maxContentBytes: config.bounds.fileBytes }),
      maxContentBytes: config.bounds.fileBytes,
      allFacts,
    }),
    types: config.types,
    fileBytes: config.bounds.fileBytes,
    writes: true,
  };
}

async function explained(caller: Identity, action: ToolName, path: string, to?: string): Promise<string[]> {
  const result = await explain(inspection(true), { caller, action, path, ...(to === undefined ? {} : { to }) });
  return formatExplanation(result, config.access.propertyKeys);
}

describe("PRD-001.R64 TASK-003 AC-10: explain on the ADR-003 fixture", () => {
  it("AC-10: an allowed action prints the granting rule and every fact", async () => {
    const lines = await explained(owner, "read", "notes/a.md");
    expect(lines).toEqual([
      `caller: ${ISSUER} alice@example.com`,
      "action: read",
      "decision: allowed",
      "rules: owner-all",
      "path: notes/a.md",
      "builtin: none",
      "need read: allowed by owner-all",
      "fact kind: file",
      "fact extension: md",
      "fact property sensitive: absent",
      "fact tags: topic",
      "fact gitCrypt coverage: false",
      "fact gitCrypt header: false",
    ]);
  });

  it("AC-10: a limit refusal names the limit, and each needed action", async () => {
    const lines = await explained(owner, "edit", "notes/my-sensitive.md");
    expect(lines).toContain("decision: refused (limit)");
    expect(lines).toContain("rules: sensitive-ro");
    expect(lines).toContain("need edit: refused by sensitive-ro (limit)");
    expect(lines).toContain("need list: allowed by owner-all");
    expect(lines).toContain("need read: allowed by owner-all");
  });

  it("AC-10: a typed property shows its value", async () => {
    const lines = await explained(owner, "edit", "notes/b.md");
    expect(lines).toContain("fact property sensitive: true");
    expect(lines).toContain("decision: refused (limit)");
  });

  it("AC-10: a deny refusal names the deny; --as issuer subject works through callerOf", async () => {
    const caller = callerOf(config.accessSource, [ISSUER, "assistant-1"]);
    const lines = await explained(caller, "move", "notes/a.md", "notes/c.md");
    expect(lines).toContain("decision: refused (deny)");
    expect(lines).toContain("rules: no-agent-moves");
    expect(lines).toContain("from need move: refused by no-agent-moves (deny)");
    expect(lines).toContain("to path: notes/c.md");
    expect(lines).toContain("to need move: refused by no-agent-moves (deny)");
  });

  it("AC-10: a built-in refusal names the restriction: dot segments, types, ciphertext, a missing file", async () => {
    expect(await explained(owner, "read", ".obsidian/app.json")).toEqual(
      expect.arrayContaining(["decision: refused (builtin)", "builtin: dot", "rules: none"]),
    );
    expect(await explained(owner, "read", "tool.exe")).toContain("builtin: type");
    expect(await explained(owner, "edit", "img.png")).toContain("builtin: type");
    const crypt = await explained(owner, "read", "vault.md");
    expect(crypt).toEqual(expect.arrayContaining(["builtin: git-crypt", "fact gitCrypt header: true", "need read: refused by crypt-names (limit)"]));
    expect(await explained(owner, "read", "notes/none.md")).toEqual(
      expect.arrayContaining(["builtin: missing", "fact tags: unknown", "fact property sensitive: unknown"]),
    );
  });

  it("AC-10 (AC-5): an unknown fact is shown as unknown and matches the limit", async () => {
    const lines = await explained(owner, "edit", "notes/bad.md");
    expect(lines).toEqual(
      expect.arrayContaining([
        "fact property sensitive: unknown",
        "fact tags: unknown",
        "decision: refused (limit)",
        "rules: sensitive-ro",
      ]),
    );
    // Search is kept by the limit: unknown never refuses an action every matching limit keeps.
    expect(await explained(owner, "search", "notes/bad.md")).toContain("decision: allowed");
  });

  it("AC-10 (R63): a move shows both ends and the restrictions it would shed", async () => {
    const allowed = await explained(owner, "move", "notes/a.md", "notes/c.md");
    expect(allowed).toEqual(expect.arrayContaining(["decision: allowed", "rules: owner-all", "R63: keeps every restriction"]));
    const shed = await explained(owner, "move", "drafts/d.md", "notes/d.md");
    expect(shed).toEqual(
      expect.arrayContaining(["decision: refused (sheds-restriction)", "rules: assistant-no-drafts", "R63: sheds assistant-no-drafts"]),
    );
    const retyped = await explained(owner, "move", "notes/a.md", "notes/a.txt");
    expect(retyped).toEqual(expect.arrayContaining(["decision: refused (type-change)", "type: a moved file keeps its file type"]));
  });

  it("ADR-003 codex F1 (G7): a move that would give the caller an action it lacks at the source is refused", async () => {
    const rules = `principals:
  assistant: { issuer: ${ISSUER}, subject: assistant-1 }
rules:
  - { id: all, files: { path: ["**"] }, allow: { assistant: [list, move] } }
  - { id: notes-read, files: { path: ["/notes/"] }, allow: { assistant: [read] } }
`;
    const own = fixtureConfig(root, rules);
    const result = await explain(
      { ...inspection(true), access: new FileAccess({ rules: own.access, source: new FactStore({ root, maxContentBytes: 1024 }), maxContentBytes: 1024 }) },
      { caller: assistant, action: "move", path: "drafts/d.md", to: "notes/d.md" },
    );
    expect(formatExplanation(result, own.access.propertyKeys)).toEqual(
      expect.arrayContaining(["decision: refused (gains-action)", "rules: notes-read", "G7: gives the caller read"]),
    );
  });

  it("ADR-003 fix A2 R2 (G7): explain allows a move that gains only create at the target", async () => {
    const rules = `principals:
  assistant: { issuer: ${ISSUER}, subject: assistant-1 }
rules:
  - { id: all, files: { path: ["**"] }, allow: { assistant: [list, read, edit, move] } }
  - { id: notes-create, files: { path: ["/notes/"] }, allow: { assistant: [create] } }
`;
    const own = fixtureConfig(root, rules);
    const result = await explain(
      { ...inspection(true), access: new FileAccess({ rules: own.access, source: new FactStore({ root, maxContentBytes: 1024 }), maxContentBytes: 1024 }) },
      { caller: assistant, action: "move", path: "drafts/d.md", to: "notes/d.md" },
    );
    expect(result).toMatchObject({ allowed: true });
    expect(formatExplanation(result, own.access.propertyKeys)).toContain("decision: allowed");
  });

  it("ADR-003 codex F20 (AC-10): explain refuses a write when writes are off, and a create on an existing file", async () => {
    expect(await explained(owner, "create", "notes/a.md")).toContain("decision: refused (exists)");
    const off = { ...inspection(true), writes: false };
    for (const [action, path] of [["create", "notes/new.md"], ["edit", "notes/a.md"], ["delete", "notes/a.md"]] as const) {
      const lines = formatExplanation(await explain(off, { caller: owner, action, path }), config.access.propertyKeys);
      expect(lines).toContain("decision: refused (writes-off)");
    }
    const move = await explain(off, { caller: owner, action: "move", path: "notes/a.md", to: "drafts/a.md" });
    expect(move).toMatchObject({ allowed: false, reason: "writes-off" });
    expect((await explain(off, { caller: owner, action: "read", path: "notes/a.md" })).allowed).toBe(true);
  });

  it("AC-10: create judges an empty note at the path, and notes it", async () => {
    const lines = await explained(owner, "create", "notes/new.md");
    expect(lines).toEqual(expect.arrayContaining(["decision: allowed", "builtin: none", "fact property sensitive: absent"]));
    expect(lines.some((line) => line.startsWith("note: create:"))).toBe(true);
  });

  it("PRD-001.R65: create of an upload type is allowed by type, judged as a file that is not Markdown", async () => {
    expect(await explained(owner, "create", "notes/new.png")).toContain("builtin: type");
    const uploads = { ...inspection(true), uploads: uploadExtensions(config.types, undefined) };
    const lines = formatExplanation(await explain(uploads, { caller: owner, action: "create", path: "notes/new.png" }), config.access.propertyKeys);
    expect(lines).toEqual(expect.arrayContaining(["decision: allowed", "builtin: none", "fact property sensitive: absent"]));
    expect(lines).toContain("note: create: an upload has the content facts of a file that is not Markdown; the server checks the bytes sent");
    const edit = await explain(uploads, { caller: owner, action: "edit", path: "img.png" });
    expect(edit.from.builtin).toBe("type");
  });

  it("AC-10: with only path rules, explain still shows content facts, and no property line", async () => {
    const pathOnly = fixtureConfig(root, `principals:
  owner-login: { issuer: ${ISSUER}, email: alice@example.com }
rules:
  - { id: owner-all, files: { path: ["**"] }, allow: { owner-login: ["*"] } }
`);
    expect(pathOnly.access.needsContent).toBe(false);
    const result = await explain(
      {
        vault: new TypeVault(pathOnly, new FakeResolver(fixtureFiles())),
        access: new FileAccess({
          rules: pathOnly.access,
          source: new FactStore({ root, maxContentBytes: pathOnly.bounds.fileBytes }),
          maxContentBytes: pathOnly.bounds.fileBytes,
          allFacts: true,
        }),
        types: pathOnly.types,
        fileBytes: pathOnly.bounds.fileBytes,
        writes: true,
      },
      { caller: owner, action: "read", path: "notes/a.md" },
    );
    const lines = formatExplanation(result, pathOnly.access.propertyKeys);
    expect(lines).toEqual(expect.arrayContaining(["decision: allowed", "fact tags: topic", "fact gitCrypt header: false"]));
    expect(lines.some((line) => line.includes("property"))).toBe(false);
  });

  it("AC-10: explain prints no content beyond the facts a rule reads", async () => {
    const lines: string[] = [];
    for (const path of Object.keys(fixtureFiles())) {
      for (const action of ["read", "edit", "search"] as const) lines.push(...(await explained(owner, action, path)));
    }
    expect(lines.join("\n")).not.toMatch(/SECRET/u);
  });

  it("AC-10: --as refuses an id the configuration does not name", () => {
    expect(() => callerOf(config.accessSource, ["nobody"])).toThrow(/not a principal id/u);
    expect(() => callerOf(config.accessSource, ["toString"])).toThrow(/not a principal id/u);
    expect(callerOf(config.accessSource, ["owner-login"])).toEqual(owner);
    expect(callerOf(config.accessSource, ["assistant"])).toEqual(assistant);
  });

  it("TASK-009 AC-5: explain prints the tags a viewer might read apart from the sure ones", async () => {
    const files = { ...fixtureFiles(), "notes/c.md": new TextEncoder().encode("#topic `#maybe`\n") };
    const result = await explain(
      { ...inspection(true), vault: new TypeVault(config, new FakeResolver(files)) },
      { caller: owner, action: "read", path: "notes/c.md" },
    );
    const lines = formatExplanation(result, config.access.propertyKeys);
    expect(lines).toEqual(expect.arrayContaining(["fact tags: topic", "fact maybe tags: maybe"]));
    expect(await explained(owner, "read", "notes/a.md")).not.toContainEqual(expect.stringContaining("maybe tags"));
  });
});

describe("PRD-001.R64 TASK-003 AC-10: audit counts files per action and per restriction", () => {
  it("AC-10: counts the owner's files on a small vault without naming any", async () => {
    const report = await auditAccess(inspection(false), { caller: owner, doc: config.accessSource });
    const lines = formatAudit(report, owner, false);
    expect(lines).toEqual([
      `caller: ${ISSUER} alice@example.com`,
      "files: 8",
      "list: 7",
      "search: 5",
      "read: 6",
      "create: 2",
      "edit: 2",
      "move: 3",
      "delete: 3",
      // Ciphertext has unknown properties, so the sensitive limit matches vault.md too.
      "limit sensitive-ro: matched 4, removed 16",
      "limit archive-hidden: matched 1, removed 7",
      "limit crypt-names: matched 1, removed 6",
      "deny no-agent-moves: matched 8, removed 0",
      "deny assistant-no-drafts: matched 1, removed 0",
    ]);
  });

  it("AC-10 (AC-4): counts what a limit not naming the caller and a deny naming it remove; writes off are shown off", async () => {
    const report = await auditAccess({ ...inspection(false), writes: false }, { caller: assistant, doc: config.accessSource });
    const lines = formatAudit(report, assistant, false);
    expect(lines).toEqual(
      expect.arrayContaining([
        // A limit not naming the caller keeps nothing: sensitive-ro hides the sensitive notes from the assistant.
        "list: 1",
        "read: 1",
        "move: off (writes are off)",
        "limit sensitive-ro: matched 4, removed 21",
        "deny no-agent-moves: matched 8, removed 8",
        "deny assistant-no-drafts: matched 1, removed 0",
      ]),
    );
  });

  it("AC-10: --list names the files under each count, and never prints content", async () => {
    const report = await auditAccess(inspection(false), { caller: owner, doc: config.accessSource });
    const lines = formatAudit(report, owner, true);
    const at = lines.indexOf("create: 2");
    expect(lines.slice(at, at + 3)).toEqual(["create: 2", "  drafts/d.md", "  notes/a.md"]);
    expect(lines).toContain("  vault.md");
    expect(lines.join("\n")).not.toMatch(/SECRET/u);
  });
});

describe("TASK-006 AC-2 (PRD-001.R2): explain on a refused spelling", () => {
  it("TASK-006 AC-2: explain refuses a refused --path or --to before the vault or git coverage is probed", async () => {
    for (const [path, to, flag] of [
      ["CON.md", undefined, "--path"],
      ["notes/a:b.md", undefined, "--path"],
      ["notes/a.md", "PROGRA~1/x.md", "--to"],
      ["notes/a.md", "fork.md/..namedfork/rsrc", "--to"],
    ] as const) {
      const checked = inspection(true);
      const coverage = vi.spyOn(checked.access, "coverage");
      const get = vi.spyOn(checked.vault, "get");
      await expect(
        explain(checked, { caller: owner, action: to === undefined ? "read" : "move", path, ...(to === undefined ? {} : { to }) }),
        path,
      ).rejects.toThrow(`${flag}: ${JSON.stringify(to ?? path)} is not a vault path`);
      expect(coverage, path).not.toHaveBeenCalled();
      expect(get, path).not.toHaveBeenCalled();
    }
  });
});
