import { access, chmod, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FakeAudit } from "./audit/testing.js";
import { run } from "./cli.js";
import { validateConfig } from "./config/config.js";
import { EXT4, heldPaths, V9FS, wsl2RootType } from "./fs/testing.js";
import { wiring, wiringWith } from "./wiring.js";

/** A configuration serving `root`, its audit files and socket in `base`. */
function validYaml(root: string, base: string, writes = false): string {
  return [
    `root: ${root}`,
    "audit:",
    `  file: ${join(base, "audit.jsonl")}`,
    `  keyFile: ${join(base, "audit.key")}`,
    "http:",
    `  socket: ${join(base, "mcp.sock")}`,
    "cloudflare:",
    "  teamDomain: https://example.cloudflareaccess.com",
    "  audience: example-audience",
    `writes: ${String(writes)}`,
    "principals:",
    "  owner: { issuer: https://example.cloudflareaccess.com, email: owner@example.com }",
    "rules:",
    '  - { id: owner-all, files: { path: ["**"] }, allow: { owner: [list] } }',
    "",
  ].join("\n");
}

describe.skipIf(process.platform !== "linux")("PRD-001.R33 wiring", () => {
  let root: string;

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "wiring-")));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const config = (writes?: boolean) =>
    validateConfig({
      root,
      audit: { file: "/var/lib/example/audit.jsonl", keyFile: "/etc/example/audit.key" },
      http: { socket: "/run/example/mcp.sock" },
      cloudflare: { teamDomain: "https://example.cloudflareaccess.com", audience: "aud" },
      ...(writes === undefined ? {} : { writes }),
    });

  it.each([
    [undefined, false],
    [false, false],
    [true, true],
  ])("PRD-001.R33: writes: %s offers write tools: %s", async (writes, offered) => {
    const opened = await wiring.tools(config(writes), new FakeAudit());
    try {
      expect(opened.tools.writes !== undefined).toBe(offered);
    } finally {
      await opened.close();
    }
  });
});

describe("TASK-006 AC-4 (PRD-001.R9, R47): the configuration's folder through the real wiring", () => {
  let base: string;

  beforeEach(async () => {
    base = await realpath(await mkdtemp(join(tmpdir(), "wiring-folder-")));
  });

  afterEach(async () => {
    await chmod(base, 0o700);
    await rm(base, { recursive: true, force: true });
  });

  it("TASK-006 AC-4 (adversary-2 G3): serve refuses a configuration in a folder group may write, stat'd on the real filesystem", async () => {
    const file = join(base, "config.yaml");
    await mkdir(join(base, "vault"));
    await writeFile(file, validYaml(join(base, "vault"), base), { mode: 0o600 });
    await chmod(base, 0o770);
    const err: string[] = [];
    const code = await run(["serve", "--config", file], { out: () => undefined, err: (l) => err.push(l) }, {
      wiring: wiringWith(() => Promise.resolve(undefined)),
      untilStopped: () => Promise.resolve(),
      host: { platform: "linux", wsl: "none" },
    });
    expect([code, err.at(-1)]).toEqual([1, `serve: invalid configuration:\n${file}: its folder ${base} is writable by group or other; move the file to a folder only its owner may write`]);
  });
});

describe.skipIf(process.platform !== "linux")("TASK-005 AC-3 (PRD-001.R9): the WSL root allowlist through the real wiring", () => {
  const REFUSAL = `root: filesystem type 0x1021997 is not supported under WSL; keep the vault in the distro's own ext4, btrfs or xfs filesystem (README "Platforms")`;
  const PROC_FD = expect.stringMatching(/^\/proc\/self\/fd\/\d+$/u) as unknown;
  let base: string;
  let root: string;
  let auditFile: string;

  beforeEach(async () => {
    base = await realpath(await mkdtemp(join(tmpdir(), "wiring-wsl-")));
    root = join(base, "vault");
    auditFile = join(base, "audit.jsonl");
    await mkdir(root);
  });

  afterEach(async () => {
    await rm(base, { recursive: true, force: true });
  });

  /** `serve` under WSL 2 whose statfs answers `types` in order; the run's exit, its last error line and each statfs call. */
  async function serve(types: readonly number[], writes: boolean) {
    const file = join(base, "config.yaml");
    // Private: a load refuses a group-writable configuration, which the umask may leave (TASK-006 AC-4).
    await writeFile(file, validYaml(root, base, writes), { mode: 0o600 });
    // Something to compare with: a start with neither stateDir nor --prev-config stops before the vault opens (TASK-043).
    const prev = join(base, "prev.yaml");
    await writeFile(prev, validYaml(root, base, writes), { mode: 0o600 });
    const { rootType, calls } = wsl2RootType(types);
    const err: string[] = [];
    const code = await run(["serve", "--config", file, "--prev-config", prev], { out: () => undefined, err: (l) => err.push(l) }, {
      wiring: wiringWith(rootType),
      untilStopped: () => Promise.resolve(),
      host: { platform: "linux", wsl: "wsl2" },
    });
    return { code, last: err.at(-1), calls };
  }

  const exists = (path: string): Promise<boolean> => access(path).then(() => true, () => false);

  it("TASK-005 AC-3: a root refused by path stops the start before the audit log exists", async () => {
    expect(await serve([V9FS], false)).toEqual({ code: 1, last: `serve: invalid configuration:\n${REFUSAL}`, calls: [{ path: root }] });
    expect(await exists(auditFile)).toBe(false);
    expect(await exists(join(base, "audit.key"))).toBe(false);
  });

  it("TASK-005 AC-3: a root allowed by path and refused on the resolver's descriptor closes the root and the audit log", async () => {
    expect(await serve([EXT4, V9FS], false)).toEqual({
      code: 1,
      last: `serve: ${REFUSAL}`,
      calls: [{ path: root }, { path: PROC_FD, held: root }],
    });
    expect(await exists(auditFile)).toBe(true);
    const held = await heldPaths();
    expect(held).not.toContain(root);
    expect(held).not.toContain(auditFile);
  });

  it("TASK-005 AC-3: with writes on, a refusal on the writer's descriptor closes both root handles and the audit log", async () => {
    expect(await serve([EXT4, EXT4, V9FS], true)).toEqual({
      code: 1,
      last: `serve: ${REFUSAL}`,
      calls: [{ path: root }, { path: PROC_FD, held: root }, { path: PROC_FD, held: root }],
    });
    const held = await heldPaths();
    expect(held).not.toContain(root);
    expect(held).not.toContain(auditFile);
  });
});

describe("TASK-016 AC-3 (PRD-001.R9): the mv check through the real wiring", () => {
  const MV_REFUSAL = "writes need GNU coreutils mv with --update=none-fail and --no-copy (9.5 or later)";
  let base: string;

  beforeEach(async () => {
    base = await realpath(await mkdtemp(join(tmpdir(), "wiring-mv-")));
    await mkdir(join(base, "vault"));
  });

  afterEach(async () => {
    await rm(base, { recursive: true, force: true });
  });

  const exists = (path: string): Promise<boolean> => access(path).then(() => true, () => false);

  /** A command under the real wiring with no usable mv; its exit, last error line and output. */
  async function start(command: "serve" | "dry-run", writes: boolean) {
    const file = join(base, "config.yaml");
    await writeFile(file, validYaml(join(base, "vault"), base, writes), { mode: 0o600 });
    const err: string[] = [];
    const out: string[] = [];
    const prev = join(base, "prev.yaml");
    await writeFile(prev, validYaml(join(base, "vault"), base, writes), { mode: 0o600 });
    const code = await run([command, "--config", file, "--prev-config", prev], { out: (l) => out.push(l), err: (l) => err.push(l) }, {
      wiring: wiringWith(() => Promise.resolve(undefined), [join(base, "no-such-mv")]),
      untilStopped: () => Promise.resolve(),
      host: { platform: "linux", wsl: "none" },
    });
    return { code, last: err.at(-1), out };
  }

  it("TASK-016 AC-3: with writes on, serve refuses and leaves no audit log or key", async () => {
    expect(await start("serve", true)).toEqual({ code: 1, last: `serve: ${MV_REFUSAL}`, out: [] });
    expect(await exists(join(base, "audit.jsonl"))).toBe(false);
    expect(await exists(join(base, "audit.key"))).toBe(false);
  });

  // dry-run reads the vault first (Linux only), then refuses with the same line.
  it.skipIf(process.platform !== "linux")("TASK-016 AC-3: with writes on, dry-run refuses with the same line", async () => {
    expect((await start("dry-run", true)).last).toBe(`dry-run: ${MV_REFUSAL}`);
  });

  it("TASK-016 AC-3: checkWrites looks for no mv with writes off and refuses with writes on, on any host", async () => {
    const checking = wiringWith(() => Promise.resolve(undefined), [join(base, "no-such-mv")]);
    const cfg = async (writes: boolean) => {
      const file = join(base, "check.yaml");
      await writeFile(file, validYaml(join(base, "vault"), base, writes), { mode: 0o600 });
      return checking.loadConfig(file);
    };
    await expect(checking.checkWrites(await cfg(false))).resolves.toBeUndefined();
    await expect(checking.checkWrites(await cfg(true))).rejects.toThrow(MV_REFUSAL);
  });

  it.skipIf(process.platform !== "linux")("TASK-016 AC-3: with writes off, dry-run looks for no mv", async () => {
    expect((await start("dry-run", false)).code).toBe(0);
  });
});
