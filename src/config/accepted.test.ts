import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { lstat, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { FolderStat } from "../fs/trusted-path.js";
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

  it("TASK-039 (PRD-001.R64): refuses an accepted file with a second hard link", async () => {
    const state = join(dir, "state");
    await writeAccepted(state, accepted);
    linkSync(join(state, ACCEPTED_FILE), join(dir, "other-name.json"));
    await expect(readAccepted(state)).rejects.toThrow(/accepted-rules\.json has more than one link; remove the other names for the file \(find -xdev -samefile on its file system lists them\)$/u);
    rmSync(join(dir, "other-name.json"));
    expect(await readAccepted(state)).toBeDefined();
  });

  it("TASK-042 AC-1, TASK-044 AC-2: reads a state 0.4 recorded with a \"?\" in a limit or deny or many \"**\", which a configuration may no longer use", async () => {
    const state = join(dir, "state");
    const recorded: AcceptedConfig = {
      ...accepted,
      selectors: { drafts: { name: ["draft-?.md"] } },
      rules: [
        ...accepted.rules,
        { id: "drafts", files: "drafts", limit: {} },
        ...["\u200B", "\u200B!d.md", "\u200B#d.md", "a/\u200B./b", "a/.\u200B./b"].map((glob, i) => ({ id: `invisible-${String(i)}`, files: { path: [glob] }, deny: { owner: ["read" as const] } })),
        { id: "deep", files: { path: ["**/a/**/b/**/c/**/d"] }, limit: {} },
        { id: "years", files: { not: { path: ["/20??/"] } }, deny: { owner: ["read"] } },
      ],
    };
    await writeAccepted(state, recorded);
    expect((await readAccepted(state))?.rules).toHaveLength(9);
    // Any other invalid rule still refuses.
    await writeAccepted(state, { ...recorded, rules: [...recorded.rules, { id: "bad", files: { path: ["!x"] }, limit: {} }] });
    await expect(readAccepted(state)).rejects.toThrow(/not a valid accepted configuration$/u);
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

describe("TASK-015 (PRD-001.R9, R47): every folder above stateDir is judged", () => {
  /** The refusal of a folder above stateDir that others may write. */
  const ABOVE_EXPOSED = "is writable by group or other without the sticky bit; remove that access (chmod go-w) or move stateDir";
  const me = process.getuid?.() ?? 0;
  const other = me === 0 ? 1 : me + 1;

  /** A folder `name` in `parent`, with `mode` whatever the umask. */
  const folder = (parent: string, name: string, mode: number): string => {
    const made = join(parent, name);
    mkdirSync(made);
    chmodSync(made, mode);
    return made;
  };

  it("TASK-015 AC-1, AC-3: a stateDir under a folder others may write without the sticky bit is refused, for reading and for recording", async () => {
    const open = folder(realpathSync(dir), "open", 0o777);
    const state = folder(open, "state", 0o700);
    const refusal = `${state}: folder ${open} on its path ${ABOVE_EXPOSED}`;
    await expect(writeAccepted(state, accepted)).rejects.toThrow(refusal);
    expect(existsSync(join(state, ACCEPTED_FILE))).toBe(false);
    chmodSync(open, 0o755);
    await writeAccepted(state, accepted);
    chmodSync(open, 0o777);
    await expect(readAccepted(state)).rejects.toThrow(refusal);
  });

  it("TASK-015 recheck 2 (PRD-001.R9): a link another user plants at a missing folder after it was judged is refused, and nothing is created through it", async () => {
    const base = realpathSync(dir);
    const sticky = folder(base, "sticky", 0o1777);
    const elsewhere = folder(base, "elsewhere", 0o700);
    const planted = join(sticky, "a");
    const state = join(planted, "state");
    let linked = false;
    // The planting happens as the walk finds the name missing; the link is another user's.
    const racing: FolderStat = async (path) => {
      try {
        const info = await lstat(path);
        return linked && path === planted ? Object.assign(info, { uid: other }) : info;
      } catch (error) {
        if (path === planted && !linked) {
          linked = true;
          await symlink(elsewhere, planted);
        }
        throw error;
      }
    };
    await expect(writeAccepted(state, accepted, racing)).rejects.toThrow(`${state}: symbolic link ${planted} on its path is not owned by the server's user or root`);
    expect(readdirSync(elsewhere)).toEqual([]);
  });

  it("TASK-015 AC-1, AC-3: a stateDir reached through a folder symlink in an exposed folder is refused at that folder", async () => {
    const base = realpathSync(dir);
    const real = folder(base, "real", 0o700);
    await writeAccepted(real, accepted);
    const exposed = folder(base, "exposed", 0o777);
    const state = join(exposed, "state");
    symlinkSync(real, state);
    const refusal = `${state}: folder ${exposed} on its path ${ABOVE_EXPOSED}`;
    await expect(readAccepted(state)).rejects.toThrow(refusal);
    await expect(writeAccepted(state, accepted)).rejects.toThrow(refusal);
  });

  it("TASK-015 AC-1: a stateDir under a sticky folder such as /tmp, owned by root or the server's user, is allowed", async () => {
    // Real /tmp: root's, mode 1777 (macOS reaches it through the root-owned /tmp symlink).
    const tmp = mkdtempSync("/tmp/accepted-sticky-");
    try {
      chmodSync(tmp, 0o700);
      const state = join(tmp, "state");
      await writeAccepted(state, accepted);
      expect(await readAccepted(state)).toBeDefined();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
    const sticky = folder(realpathSync(dir), "sticky", 0o1777);
    const state = join(sticky, "state");
    await writeAccepted(state, accepted);
    expect(await readAccepted(state)).toBeDefined();
  });

  it("TASK-015 AC-1, AC-3: a folder above stateDir, or a symbolic link on its path, that another user owns is refused", async () => {
    const sticky = folder(realpathSync(dir), "sticky", 0o1777);
    const real = folder(realpathSync(dir), "real", 0o700);
    await writeAccepted(real, accepted);
    const link = join(sticky, "state");
    symlinkSync(real, link);
    expect(await readAccepted(link)).toBeDefined();
    const ownedBy =
      (at: string): FolderStat =>
      async (path) =>
        Object.assign(await lstat(path), path === at ? { uid: other } : {});
    await expect(readAccepted(link, ownedBy(sticky))).rejects.toThrow(`${link}: folder ${sticky} on its path is not owned by the server's user or root; chown it to that user, but never a system folder such as /home`);
    await expect(writeAccepted(link, accepted, ownedBy(sticky))).rejects.toThrow(`${link}: folder ${sticky} on its path is not owned by the server's user or root; chown it to that user, but never a system folder such as /home`);
    await expect(readAccepted(link, ownedBy(link))).rejects.toThrow(`${link}: symbolic link ${link} on its path is not owned by the server's user or root; chown it to that user, but never a system folder such as /home`);
    await expect(readAccepted(link, ownedBy(real))).rejects.toThrow(`${link} is not owned by the server's user; chown it to that user`);
  });

  it("TASK-015 AC-1: the accepted state is read and recorded in the real folder that was judged, not stateDir resolved again", async () => {
    const base = realpathSync(dir);
    const good = folder(base, "good", 0o700);
    await writeAccepted(good, accepted);
    const bad = folder(base, "bad", 0o700);
    await writeAccepted(bad, { ...accepted, root: "/srv/elsewhere" });
    const link = join(base, "state");
    symlinkSync(good, link);
    // Retargets the link once the lookup has judged the folder it named: only a path resolved again would see it.
    const retarget: FolderStat = async (path) => {
      const info = await lstat(path);
      if (path === good) {
        await rm(link);
        await symlink(bad, link);
      }
      return info;
    };
    expect((await readAccepted(link, retarget))?.root).toBe("/srv/vault");
    await rm(link);
    symlinkSync(good, link);
    await writeAccepted(link, { ...accepted, root: "/srv/recorded" }, retarget);
    expect((await readAccepted(good))?.root).toBe("/srv/recorded");
    expect((await readAccepted(bad))?.root).toBe("/srv/elsewhere");
  });

  it("TASK-016 AC-5: .. after a missing folder is refused by the walk before writeAccepted creates anything", async () => {
    const base = realpathSync(dir);
    const state = `${base}/missing/../state`;
    await expect(writeAccepted(state, accepted)).rejects.toThrow("has .. after a missing folder");
    expect(readdirSync(base)).toEqual([]);
  });

  it("TASK-015 AC-1, AC-3: the folders passed before a missing component are judged: a missing folder, a dangling link, a link to a missing folder", async () => {
    const base = realpathSync(dir);
    const exposed = folder(base, "exposed", 0o777);
    const missing = join(exposed, "a", "state");
    await expect(readAccepted(missing)).rejects.toThrow(`${missing}: folder ${exposed} on its path ${ABOVE_EXPOSED}`);
    symlinkSync(join(base, "nowhere"), join(exposed, "d"));
    const dangling = join(exposed, "d", "state");
    await expect(readAccepted(dangling)).rejects.toThrow(`${dangling}: folder ${exposed} on its path ${ABOVE_EXPOSED}`);
    // Without the exposed folder the same paths still read as nothing accepted yet.
    chmodSync(exposed, 0o755);
    expect(await readAccepted(missing)).toBeUndefined();
    expect(await readAccepted(dangling)).toBeUndefined();
  });

  it("TASK-032: a stateDir through a file or a link loop under a folder others may write names that folder", async () => {
    const base = realpathSync(dir);
    const exposed = folder(base, "exposed", 0o777);
    writeFileSync(join(exposed, "plain"), "");
    symlinkSync(join(exposed, "loop"), join(exposed, "loop"));
    for (const state of [join(exposed, "plain", "state"), join(exposed, "loop", "state")]) {
      await expect(readAccepted(state), state).rejects.toThrow(`${state}: folder ${exposed} on its path ${ABOVE_EXPOSED}`);
      await expect(writeAccepted(state, accepted), state).rejects.toThrow(`${state}: folder ${exposed} on its path ${ABOVE_EXPOSED}`);
    }
  });

  it("TASK-015 AC-1: a missing stateDir under a sticky folder such as /tmp reads as nothing accepted yet", async () => {
    const tmp = mkdtempSync("/tmp/accepted-sticky-");
    try {
      expect(await readAccepted(join(tmp, "a", "state"))).toBeUndefined();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("TASK-015 AC-1: a recording judges the existing folders before it creates one, so a planted link receives nothing", async () => {
    const base = realpathSync(dir);
    const elsewhere = folder(base, "elsewhere", 0o700);
    const exposed = folder(base, "exposed", 0o777);
    symlinkSync(elsewhere, join(exposed, "a"));
    const state = join(exposed, "a", "state");
    await expect(writeAccepted(state, accepted)).rejects.toThrow(`${state}: folder ${exposed} on its path ${ABOVE_EXPOSED}`);
    expect(existsSync(join(elsewhere, "state"))).toBe(false);
  });
});
