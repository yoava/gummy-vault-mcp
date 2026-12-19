import { existsSync } from "node:fs";
import { release } from "node:os";

/** WSL as detected: none (native Linux or not Linux), WSL 2 on its stock kernel, or any other WSL. */
export type Wsl = "none" | "wsl2" | "unknown";

/** The facts about the host a start depends on (ADR-004 M0, W0). */
export interface Host {
  readonly platform: NodeJS.Platform;
  readonly wsl: Wsl;
}

/** Where host facts come from; injectable so a test can stand in for any host. */
export interface HostProbes {
  readonly platform: NodeJS.Platform;
  readonly release: () => string;
  readonly exists: (path: string) => boolean;
}

/** Registered by WSL's interop service; `-late` is the name some WSL releases use. */
const INTEROP = ["/proc/sys/fs/binfmt_misc/WSLInterop", "/proc/sys/fs/binfmt_misc/WSLInterop-late"];

/** Microsoft's stock WSL 2 kernel release suffix. */
const STOCK_WSL2 = /-microsoft-standard-WSL2$/u;

/**
 * The host: its platform, and only on Linux whether it is WSL. WSL is a
 * kernel release naming Microsoft or a WSL interop entry; the supported
 * WSL 2 profile is the stock kernel. A custom kernel with neither marker
 * reads as native Linux.
 */
export function hostOf(probes: HostProbes = { platform: process.platform, release, exists: existsSync }): Host {
  const { platform } = probes;
  if (platform !== "linux") return { platform, wsl: "none" };
  const kernel = probes.release();
  if (!/microsoft/iu.test(kernel) && !INTEROP.some((path) => probes.exists(path))) return { platform, wsl: "none" };
  return { platform, wsl: STOCK_WSL2.test(kernel) ? "wsl2" : "unknown" };
}
