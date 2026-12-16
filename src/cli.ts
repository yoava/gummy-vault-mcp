import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { packageVersion } from "./version.js";

export interface Output {
  out: (line: string) => void;
  err: (line: string) => void;
}

/** Walking skeleton: answers `--version`; everything else is a usage error. */
export function run(args: readonly string[], io: Output): number {
  if (args.length === 1 && args[0] === "--version") {
    io.out(packageVersion());
    return 0;
  }
  io.err("usage: --version");
  return 2;
}

function invokedDirectly(): boolean {
  const entry = process.argv[1];
  return (
    entry !== undefined &&
    realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url))
  );
}

if (invokedDirectly()) {
  process.exitCode = run(process.argv.slice(2), {
    out: (line) => process.stdout.write(`${line}\n`),
    err: (line) => process.stderr.write(`${line}\n`),
  });
}
