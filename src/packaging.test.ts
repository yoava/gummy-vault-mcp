import { execFileSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, posix } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import ts from "typescript";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
  version: string;
  bin: Record<string, string>;
  dependencies: Record<string, string>;
};
/** Top-level entries of the package: the allowlist plus what npm always adds. */
const TOP_LEVEL = ["CHANGELOG.md", "LICENSE", "README.md", "SECURITY.md", "dist", "examples", "package.json"];

/** npm's CLI script: the one npm runs under, else the one installed beside this Node. */
function npmCli(): string {
  const candidates = [process.env["npm_execpath"], join(dirname(process.execPath), "..", "lib", "node_modules", "npm", "bin", "npm-cli.js")];
  const found = candidates.find((path) => path !== undefined && basename(path) === "npm-cli.js" && existsSync(path));
  if (found === undefined) throw new Error(`npm-cli.js not found; looked at ${candidates.filter(Boolean).join(", ")}`);
  return found;
}

/** The regular files in a gzipped tar from `npm pack` (ustar, with pax path records), paths without the `package/` prefix. */
function untar(archive: Buffer): Map<string, Buffer> {
  const data = gunzipSync(archive);
  const files = new Map<string, Buffer>();
  const field = (at: number, length: number): string => data.toString("utf8", at, at + length).replace(/\0.*$/su, "");
  let paxPath: string | undefined;
  for (let at = 0; at + 512 <= data.length && data[at] !== 0; ) {
    const size = Number.parseInt(field(at + 124, 12).trim() || "0", 8);
    const type = field(at + 156, 1);
    const prefix = field(at + 345, 155);
    const body = data.subarray(at + 512, at + 512 + size);
    if (type === "x") {
      paxPath = /(?:^|\n)\d+ path=([^\n]*)\n/u.exec(body.toString("utf8"))?.[1];
    } else {
      const path = paxPath ?? (prefix === "" ? field(at, 100) : `${prefix}/${field(at, 100)}`);
      paxPath = undefined;
      if (type === "0" || type === "") files.set(path.replace(/^package\//u, ""), Buffer.from(body));
    }
    at += 512 + Math.ceil(size / 512) * 512;
  }
  return files;
}

describe("ADR-005: the npm package holds what runs and nothing else", () => {
  let stage: string | undefined;
  let installed = "";
  let packed: string[] = [];

  beforeAll(() => {
    stage = mkdtempSync(join(tmpdir(), "gvm-pack-"));
    const project = join(stage, "project");
    installed = join(stage, "installed");
    mkdirSync(project);
    for (const file of ["package.json", "README.md", "LICENSE", "CHANGELOG.md", "SECURITY.md"]) copyFileSync(join(root, file), join(project, file));
    cpSync(join(root, "examples"), join(project, "examples"), { recursive: true });
    // Type packages resolve from the config's folder. The build emits tests too, as a stale dist/ may hold them, so the allowlist must leave them out.
    symlinkSync(join(root, "node_modules"), join(project, "node_modules"), "junction");
    writeFileSync(join(project, "tsconfig.json"), JSON.stringify({ extends: join(root, "tsconfig.json"), compilerOptions: { rootDir: join(root, "src"), outDir: join(project, "dist") }, include: [join(root, "src")] }));
    execFileSync(process.execPath, [join(root, "node_modules", "typescript", "bin", "tsc"), "-p", join(project, "tsconfig.json")], { stdio: "pipe" });
    execFileSync(process.execPath, [npmCli(), "pack", "--ignore-scripts", "--pack-destination", stage], { cwd: project, stdio: "pipe" });
    const [tarball] = readdirSync(stage).filter((name) => name.endsWith(".tgz"));
    if (tarball === undefined) throw new Error("npm pack wrote no tarball");
    const files = untar(readFileSync(join(stage, tarball)));
    for (const [path, content] of files) {
      mkdirSync(dirname(join(installed, path)), { recursive: true });
      writeFileSync(join(installed, path), content);
    }
    packed = [...files.keys()].sort();
    // Only the dependencies come from outside the tarball; the code runs from what was packed.
    symlinkSync(join(root, "node_modules"), join(installed, "node_modules"), "junction");
  }, 120_000);

  afterAll(() => {
    if (stage !== undefined) rmSync(stage, { recursive: true, force: true });
  });

  it("ADR-005: the package's top-level entries are exactly the allowlist and npm's own", () => {
    expect([...new Set(packed.map((path) => path.split("/")[0]))].sort()).toEqual(TOP_LEVEL);
  });

  it("ADR-005: the package holds no source map, test or test helper", () => {
    expect(packed.filter((path) => /\.map$|\.test\.js$|(^|\/)testing\.js$/u.test(path))).toEqual([]);
  });

  it("ADR-005: the packed binary starts and reports the package version", () => {
    const bin = manifest.bin["gummy-vault-mcp"];
    expect(bin).toBe("dist/cli.js");
    expect(readFileSync(join(installed, "dist", "cli.js"), "utf8").startsWith("#!/usr/bin/env node\n")).toBe(true);
    const out = execFileSync(process.execPath, [join(installed, "dist", "cli.js"), "--version"], { encoding: "utf8" });
    expect(out.trim()).toBe(manifest.version);
  });

  it("ADR-005: every literal import in the packed code resolves to a packed file, a runtime dependency or a node builtin", () => {
    const missing: string[] = [];
    for (const path of packed.filter((entry) => entry.endsWith(".js"))) {
      for (const { fileName: specifier } of ts.preProcessFile(readFileSync(join(installed, path), "utf8"), true, true).importedFiles) {
        if (specifier.startsWith("node:")) continue;
        if (specifier.startsWith(".")) {
          if (!packed.includes(posix.join(posix.dirname(path), specifier))) missing.push(`${path}: ${specifier}`);
          continue;
        }
        const name = specifier.startsWith("@") ? specifier.split("/").slice(0, 2).join("/") : (specifier.split("/")[0] ?? "");
        if (!(name in manifest.dependencies)) missing.push(`${path}: ${specifier}`);
      }
    }
    expect(missing).toEqual([]);
  });
});
