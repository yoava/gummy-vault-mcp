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
});
