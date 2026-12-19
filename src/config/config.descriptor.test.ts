import type * as FsPromises from "node:fs/promises";
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigError, loadConfig } from "./config.js";

/** The path whose next open swaps `replacement` in over it, once the descriptor is open. */
const swap = vi.hoisted(() => ({ path: "", replacement: "" }));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>();
  const open: typeof actual.open = async (...args) => {
    const handle = await actual.open(...args);
    if (swap.replacement !== "" && args[0] === swap.path) {
      await actual.rename(swap.replacement, swap.path);
      swap.replacement = "";
    }
    return handle;
  };
  return { ...actual, open, default: { ...actual, open } };
});

const text = (root: string): string => `root: ${root}
audit:
  file: /var/lib/vault/audit.jsonl
  keyFile: /etc/vault/audit.key
http:
  socket: ${dirname(root)}/mcp.sock
cloudflare:
  teamDomain: https://example.cloudflareaccess.com
  audience: example-audience
principals:
  user: { issuer: https://example.cloudflareaccess.com, subject: user@example.com }
rules:
  - { id: user-all, files: { path: ["**"] }, allow: { user: [list, search, read] } }
`;

describe("TASK-006 AC-4 (adversary F3, PRD-001.R47): the owner check judges the opened descriptor, not the path", () => {
  let base: string;
  let path: string;
  let replacement: string;
  beforeEach(async () => {
    base = await realpath(await mkdtemp(join(tmpdir(), "config-descriptor-")));
    await mkdir(join(base, "vault"));
    path = join(base, "config.yaml");
    replacement = join(base, "replacement.yaml");
    await writeFile(path, text(join(base, "vault")));
    await writeFile(replacement, text(join(base, "vault")));
  });
  afterEach(async () => {
    swap.replacement = "";
    await rm(base, { recursive: true, force: true });
  });

  /** Loads `path` with every default, after arming the swap of `replacement` over it. */
  const loadSwapped = (): Promise<readonly string[] | "loaded"> => {
    Object.assign(swap, { path, replacement });
    return loadConfig(path).then(
      () => "loaded",
      (error: unknown) => {
        if (error instanceof ConfigError) return error.problems;
        throw error;
      },
    );
  };

  it("TASK-006 AC-4 (adversary F3): an opened group-writable file is refused although a 0600 file holds the path at the check", async () => {
    await chmod(path, 0o664);
    await chmod(replacement, 0o600);
    expect(await loadSwapped()).toEqual([`${path} is writable by group or other; set mode 0600`]);
    expect(swap.replacement).toBe("");
  });

  it("TASK-006 AC-4 (adversary F3): an opened 0600 file passes the owner check although a group-writable file holds the path; the placement check then sees the swap", async () => {
    await chmod(path, 0o600);
    await chmod(replacement, 0o666);
    expect(await loadSwapped()).toEqual(["configuration file: changed while it was read"]);
    expect(swap.replacement).toBe("");
  });
});
