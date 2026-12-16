#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { startServer } from "./server.js";
import { wiring, type Wiring } from "./wiring.js";
import { packageVersion } from "./version.js";

export interface Output {
  out: (line: string) => void;
  err: (line: string) => void;
}

export interface CliDeps {
  readonly wiring: Wiring;
  /** Resolves when the server should stop. */
  readonly untilStopped: () => Promise<void>;
}

export const USAGE =
  "usage: gummy-vault-mcp --version | serve --config <file> | dry-run --config <file>";

/** Entry point; resolves to the process exit code. */
export async function run(
  args: readonly string[],
  io: Output,
  deps: CliDeps = { wiring, untilStopped: untilSignal },
): Promise<number> {
  if (args.length === 1 && args[0] === "--version") {
    io.out(packageVersion());
    return 0;
  }
  const [command, flag, file, ...rest] = args;
  if (
    (command !== "serve" && command !== "dry-run") ||
    flag !== "--config" ||
    file === undefined ||
    rest.length > 0
  ) {
    io.err(USAGE);
    return 2;
  }
  try {
    const config = await deps.wiring.loadConfig(file);
    if (command === "dry-run") {
      const report = await deps.wiring.dryRun(config);
      for (const path of report.servable) io.out(path);
      for (const [rule, count] of Object.entries(report.denied)) {
        io.out(`denied ${rule}: ${String(count)}`);
      }
      return 0;
    }
    const audit = await deps.wiring.audit(config);
    try {
      const view = await deps.wiring.tools(config, audit);
      try {
        await audit.append({ time: new Date().toISOString(), event: "config", bytes: 0, outcome: "ok", reason: "loaded" });
        const server = await startServer(config, {
          audit,
          tools: view.tools,
          authenticate: deps.wiring.authenticate(config),
          log: io.err,
        });
        try {
          await audit.append({ time: new Date().toISOString(), event: "start", bytes: 0, outcome: "ok", reason: "listening" });
          io.err(`listening on ${server.address}`);
          await deps.untilStopped();
        } finally {
          await server.close();
        }
        return 0;
      } finally {
        await view.close();
      }
    } finally {
      await audit.close();
    }
  } catch (error) {
    io.err(`${command}: ${error instanceof Error ? error.message : "failed"}`);
    return 1;
  }
}

function untilSignal(): Promise<void> {
  return new Promise((resolve) => {
    process.once("SIGINT", () => {
      resolve();
    });
    process.once("SIGTERM", () => {
      resolve();
    });
  });
}

function invokedDirectly(): boolean {
  const entry = process.argv[1];
  return (
    entry !== undefined &&
    realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url))
  );
}

if (invokedDirectly()) {
  process.exitCode = await run(process.argv.slice(2), {
    out: (line) => process.stdout.write(`${line}\n`),
    err: (line) => process.stderr.write(`${line}\n`),
  });
}
