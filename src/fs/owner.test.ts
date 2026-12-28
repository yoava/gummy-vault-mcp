import { Stats } from "node:fs";
import { describe, expect, it } from "vitest";

import { requireOwner } from "./owner.js";

function stats(uid: number, mode: number): Stats {
  return Object.assign(Object.create(Stats.prototype) as Stats, { uid, mode });
}

describe("requireOwner", () => {
  const me = process.getuid?.() ?? -1;

  it("PRD-001.R64: refuses another user's file", () => {
    expect(() => {
      requireOwner(stats(me + 1, 0o100600), "f", 0o022, "writable");
    }).toThrow("f is not owned by the server's user; chown it to that user");
  });

  it("PRD-001.R64: refuses any of the given mode bits and accepts the rest", () => {
    expect(() => {
      requireOwner(stats(me, 0o100620), "f", 0o022, "writable by group or other");
    }).toThrow("f is writable by group or other");
    expect(() => {
      requireOwner(stats(me, 0o100644), "f", 0o022, "writable");
    }).not.toThrow();
  });

  it("TASK-006 AC-4: with root allowed, refuses another user's folder and accepts root's", () => {
    expect(() => {
      requireOwner(stats(me + 1, 0o040755), "d", 0o022, "writable", "user or root");
    }).toThrow("d is not owned by the server's user or root; chown it to that user");
    expect(() => {
      requireOwner(stats(0, 0o040755), "d", 0o022, "writable", "user or root");
    }).not.toThrow();
  });

  it("TASK-050 AC-1: names the namespace, not a chown, for a folder whose owner a user namespace without root hides", () => {
    const unit = `${String(me)} ${String(me)} 1\n`;
    const judge = (uid: number, owners: "user" | "user or root", map: string | undefined) => () => {
      requireOwner(stats(uid, 0o040755), "d", 0o022, "writable", owners, () => map);
    };
    expect(judge(65534, "user or root", unit)).toThrow(/^d has an owner this process cannot see, .*user namespace does not map root; .*PrivateTmp.*do not chown the folder$/);
    const chown = "d is not owned by the server's user or root; chown it to that user";
    expect(judge(65534, "user or root", "0 0 4294967295\n")).toThrow(chown);
    expect(judge(65534, "user or root", undefined)).toThrow(chown);
    expect(judge(65534, "user", unit)).toThrow("d is not owned by the server's user; chown it to that user");
    expect(judge(me, "user or root", unit)).not.toThrow();
  });
});
