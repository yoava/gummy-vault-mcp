import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FakeAudit } from "./audit/testing.js";
import { validateConfig } from "./config/config.js";
import { wiring } from "./wiring.js";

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
      audit: { file: "/var/log/example/audit.jsonl", keyFile: "/etc/example/audit.key" },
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
