import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { mapsUid } from "./user-namespace.js";

const HOST = "         0          0 4294967295\n";
const USER_UNIT = "      1000       1000          1\n";
const ROOTLESS_CONTAINER = "         0       1000          1\n         1     100000      65536\n";

describe("mapsUid", () => {
  it("TASK-050 AC-1: knows every id on the host and only the user's in a sandboxed user unit", () => {
    expect([0, 1000, 65534].map((uid) => mapsUid(HOST, uid))).toEqual([true, true, true]);
    expect([0, 999, 1000, 1001, 65534].map((uid) => mapsUid(USER_UNIT, uid))).toEqual([false, false, true, false, false]);
  });

  it("TASK-050 AC-1: reads every line of the map", () => {
    expect([0, 1, 65534, 65536, 65537].map((uid) => mapsUid(ROOTLESS_CONTAINER, uid))).toEqual([true, true, true, true, false]);
  });

  it("TASK-050 AC-1: sees no namespace without a map, or in one it cannot read whole", () => {
    for (const map of [undefined, "", "\n", "garbage\n", "1000 1000\n", "-1 0 5\n", `${USER_UNIT}garbage\n`]) expect(mapsUid(map, 0)).toBe(true);
  });
});

describe("the runbook's user unit", () => {
  it("TASK-050 AC-3: sets no option beyond those a start under systemd was checked with", () => {
    const runbook = readFileSync("docs/current/runbooks/deploy-cloudflare.md", "utf8");
    const service = /^\[Service\]\n([^[]*)/m.exec(runbook)?.[1] ?? "";
    const options = service.split("\n").flatMap((line) => /^\s*(\w+)\s*=/.exec(line)?.[1] ?? []);
    expect(new Set(options)).toEqual(new Set(["ExecStart", "Restart", "NoNewPrivileges", "UMask"]));
  });
});
