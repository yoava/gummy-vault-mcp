import { describe, expect, it } from "vitest";
import { hostOf, type Host } from "./host.js";

const INTEROP = "/proc/sys/fs/binfmt_misc/WSLInterop";
const INTEROP_LATE = "/proc/sys/fs/binfmt_misc/WSLInterop-late";

/** The host for `platform`, `release` and the files that exist, with every probe recorded. */
function probe(platform: NodeJS.Platform, release: string, files: readonly string[] = []): { host: Host; probes: string[] } {
  const probes: string[] = [];
  const host = hostOf({
    platform,
    release: () => {
      probes.push("release");
      return release;
    },
    exists: (path) => {
      probes.push(path);
      return files.includes(path);
    },
  });
  return { host, probes };
}

describe("TASK-005 AC-4 (PRD-001.R45): host facts", () => {
  it("TASK-005 AC-4: off Linux only the platform is read", () => {
    for (const platform of ["darwin", "win32", "freebsd"] as const) {
      expect(probe(platform, "5.15.153.1-microsoft-standard-WSL2", [INTEROP])).toEqual({ host: { platform, wsl: "none" }, probes: [] });
    }
  });

  it("TASK-005 AC-4: native Linux has neither marker", () => {
    expect(probe("linux", "6.8.0-49-generic")).toEqual({
      host: { platform: "linux", wsl: "none" },
      probes: ["release", INTEROP, INTEROP_LATE],
    });
  });

  it("TASK-005 AC-4: the stock WSL 2 kernel is the supported profile, with or without an interop entry", () => {
    for (const files of [[], [INTEROP], [INTEROP_LATE]]) {
      expect(probe("linux", "5.15.153.1-microsoft-standard-WSL2", files).host).toEqual({ platform: "linux", wsl: "wsl2" });
    }
    expect(probe("linux", "6.6.36.6-microsoft-standard-WSL2").host.wsl).toBe("wsl2");
  });

  it.each([
    ["WSL 1", "4.4.0-19041-Microsoft", []],
    ["a custom kernel naming Microsoft", "6.6.36-microsoft-custom-WSL2", []],
    ["a stock suffix with a local tag", "5.15.153.1-microsoft-standard-WSL2+", []],
    ["a custom kernel with the interop entry", "6.9.0-custom", [INTEROP]],
    ["a custom kernel with the late interop entry", "6.9.0-custom", [INTEROP_LATE]],
    ["a lowercase stock-like suffix", "5.15.153.1-microsoft-standard-wsl2", []],
  ])("TASK-005 AC-4: %s is WSL of unknown version", (_name, release, files) => {
    expect(probe("linux", release, files).host).toEqual({ platform: "linux", wsl: "unknown" });
  });
});
