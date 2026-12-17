import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { AcceptedConfig } from "../policy/diff.js";
import { ACCEPTED_FILE, readAccepted, writeAccepted } from "./accepted.js";

const ISSUER = "https://example.cloudflareaccess.com";

const accepted: AcceptedConfig = {
  principals: { owner: { issuer: ISSUER, email: "owner@example.com" } },
  roles: {},
  selectors: {},
  rules: [{ id: "owner-all", files: { path: ["**"] }, allow: { owner: ["list", "read"] } }],
  writes: true,
  root: "/srv/vault",
  types: { md: "text/markdown", png: "image/png" },
  uploads: ["png"],
  fileBytes: 1_048_576,
  uploadBytes: 1_048_576,
  responseBytes: 4_194_304,
  requestBytes: 3_145_728,
  origins: ["https://app.example.com"],
  cloudflare: { teamDomain: ISSUER, audience: "example-audience" },
};

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "gvm-accepted-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("ADR-003 review2: the accepted state", () => {
  it("ADR-003 review2 F3 (PRD-001.R64): stores writes, root, types and the cloudflare settings with the rules", async () => {
    const state = join(dir, "state");
    await writeAccepted(state, accepted);
    expect(await readAccepted(state)).toEqual({
      ...accepted,
      rules: [{ id: "owner-all", files: { path: ["**"] }, allow: { owner: ["list", "read"] } }],
    });
  });

  it("ADR-003 review2 F5 (PRD-001.R64): refuses an accepted file reached through a symlink", async () => {
    const elsewhere = join(dir, "elsewhere");
    await writeAccepted(elsewhere, accepted);
    const state = join(dir, "state");
    mkdirSync(state, { mode: 0o700 });
    symlinkSync(join(elsewhere, ACCEPTED_FILE), join(state, ACCEPTED_FILE));
    await expect(readAccepted(state)).rejects.toThrow(/accepted-rules\.json is a symlink$/u);
  });

  it("ADR-003 review2 F5 (PRD-001.R64): refuses an accepted file group or other can write", async () => {
    const state = join(dir, "state");
    await writeAccepted(state, accepted);
    chmodSync(join(state, ACCEPTED_FILE), 0o620);
    await expect(readAccepted(state)).rejects.toThrow(/accepted-rules\.json is writable by group or other; set mode 0600$/u);
    chmodSync(join(state, ACCEPTED_FILE), 0o602);
    await expect(readAccepted(state)).rejects.toThrow(/writable by group or other/u);
    chmodSync(join(state, ACCEPTED_FILE), 0o644);
    expect(await readAccepted(state)).toBeDefined();
  });

  it("ADR-003 review2 F5 (PRD-001.R64): refuses a stateDir group or other can write, for reading and for recording", async () => {
    const state = join(dir, "state");
    await writeAccepted(state, accepted);
    chmodSync(state, 0o777);
    await expect(readAccepted(state)).rejects.toThrow(/state is writable by group or other; set mode 0700$/u);
    await expect(writeAccepted(state, accepted)).rejects.toThrow(/state is writable by group or other; set mode 0700$/u);
    expect(statSync(state).mode & 0o777).toBe(0o777);
    const empty = join(dir, "empty");
    mkdirSync(empty);
    chmodSync(empty, 0o770);
    await expect(readAccepted(empty)).rejects.toThrow(/writable by group or other/u);
  });

  it("PRD-001.R64: no stateDir folder or no accepted file means nothing was accepted yet", async () => {
    expect(await readAccepted(join(dir, "missing"))).toBeUndefined();
    const state = join(dir, "state");
    mkdirSync(state, { mode: 0o700 });
    expect(await readAccepted(state)).toBeUndefined();
  });
});

describe("PRD-001.R64 review: the accepted upload set", () => {
  it("PRD-001.R64 review: stores the upload set, reads a state without one as none, and refuses a malformed one", async () => {
    const state = join(dir, "state");
    await writeAccepted(state, { ...accepted, uploads: ["webp", "png", "png"] });
    expect((await readAccepted(state))?.uploads).toEqual(["png", "webp"]);
    const legacy: Record<string, unknown> = { ...accepted };
    delete legacy.uploads;
    writeFileSync(join(state, ACCEPTED_FILE), JSON.stringify(legacy));
    expect((await readAccepted(state))?.uploads).toEqual([]);
    writeFileSync(join(state, ACCEPTED_FILE), JSON.stringify({ ...accepted, uploads: [1] }));
    await expect(readAccepted(state)).rejects.toThrow(/not a valid accepted configuration$/u);
  });

  it("ADR-003 codex F25 (PRD-001.R64): stores the size bounds and origins, reads a state without them as none", async () => {
    const state = join(dir, "state");
    await writeAccepted(state, { ...accepted, origins: ["https://b.example.com", "https://a.example.com"] });
    expect(await readAccepted(state)).toMatchObject({
      fileBytes: 1_048_576,
      uploadBytes: 1_048_576,
      responseBytes: 4_194_304,
      requestBytes: 3_145_728,
      origins: ["https://a.example.com", "https://b.example.com"],
    });
    const legacy: Record<string, unknown> = { ...accepted };
    delete legacy.fileBytes;
    delete legacy.uploadBytes;
    delete legacy.responseBytes;
    delete legacy.requestBytes;
    delete legacy.origins;
    writeFileSync(join(state, ACCEPTED_FILE), JSON.stringify(legacy));
    expect(await readAccepted(state)).toMatchObject({ fileBytes: 0, uploadBytes: 0, responseBytes: 0, requestBytes: 0, origins: [] });
    const bads = [{ fileBytes: -1 }, { uploadBytes: 1.5 }, { responseBytes: "1" }, { requestBytes: -2 }, { origins: [1] }, { origins: "https://a.example.com" }];
    for (const bad of bads) {
      writeFileSync(join(state, ACCEPTED_FILE), JSON.stringify({ ...accepted, ...bad }));
      await expect(readAccepted(state)).rejects.toThrow(/not a valid accepted configuration$/u);
    }
  });
});
