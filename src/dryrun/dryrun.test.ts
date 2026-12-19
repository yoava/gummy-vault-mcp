import { execFileSync } from "node:child_process";
import { link, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseConfig } from "../config/config.js";
import { dryRun } from "./dryrun.js";

function configFor(root: string) {
  return parseConfig(`
root: ${root}
audit: { file: /var/lib/audit.jsonl, keyFile: /etc/audit.key }
http: { socket: /run/mcp.sock }
cloudflare: { teamDomain: "https://example.cloudflareaccess.com", audience: example }
`);
}

describe.skipIf(process.platform !== "linux")("dry run", () => {
  it("PRD-001.R16 and ADR-003 AC-7: lists servable files and counts denials per rule, ciphertext included, without naming them", async () => {
    const base = await realpath(await mkdtemp(join(tmpdir(), "dryrun-")));
    try {
      const root = join(base, "vault");
      await mkdir(join(root, "notes", ".obsidian"), { recursive: true });
      await mkdir(join(root, ".git"));
      await writeFile(join(root, "notes", "a.md"), "a");
      await writeFile(join(root, "notes", "b.png"), "b");
      await writeFile(join(root, "notes", ".obsidian", "secret-app.json"), "{}");
      await writeFile(join(root, ".git", "secret-config"), "x");
      await writeFile(join(root, "secret-tool.exe"), "x");
      await writeFile(join(root, "secret-hard.md"), "x");
      await link(join(root, "secret-hard.md"), join(base, "twin.md"));
      await symlink(join(root, "notes", "a.md"), join(root, "secret-link.md"));
      execFileSync("mkfifo", [join(root, "secret-pipe.md")]);
      await writeFile(join(root, "secret-bad.md"), new Uint8Array([0xff]));
      await writeFile(join(root, "secret-crypt.md"), new Uint8Array([0, 0x47, 0x49, 0x54, 0x43, 0x52, 0x59, 0x50, 0x54, 0, 1]));

      const report = await dryRun(configFor(root));
      expect(report.servable).toEqual(["notes/a.md", "notes/b.png"]);
      expect(report.denied).toEqual({ dot: 2, type: 1, special: 3, unparseable: 1, "git-crypt": 1 });
      expect(JSON.stringify(report)).not.toContain("secret");
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });
});
