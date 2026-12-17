#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Config } from "./contracts.js";
import { acceptedOf, readAccepted, writeAccepted } from "./config/accepted.js";
import { parseConfig, readConfigResolved, readConfigText } from "./config/config.js";
import { migrateConfigText } from "./config/migrate.js";
import { type AcceptedConfig, diffConfigs, EMPTY_CONFIG, type RulesDiff } from "./policy/diff.js";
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

export const USAGE = [
  "usage: gummy-vault-mcp --version",
  "       gummy-vault-mcp serve --config <file> [--prev-config <file>]",
  "       gummy-vault-mcp dry-run --config <file> [--prev-config <file>]",
  "       gummy-vault-mcp diff --config [<old>] <new>   (no old: against an empty configuration, the first start's ack)",
  "       gummy-vault-mcp migrate-config --config <file>",
  "exit: 0 ok; 1 error; 2 usage; 3 diff found widenings, or serve refused a widening without its ack",
].join("\n");

/** Exit code for widenings: `diff` found some, or a start refused them unacknowledged (R64). */
export const WIDENED = 3;

type StartCommand = { readonly name: "serve" | "dry-run"; readonly config: string; readonly prev?: string };

type Command =
  | StartCommand
  | { readonly name: "diff"; readonly old?: string; readonly new: string }
  | { readonly name: "migrate-config"; readonly config: string };

function parse(args: readonly string[]): Command | undefined {
  const [name, flag, file, ...rest] = args;
  if (flag !== "--config" || file === undefined) return undefined;
  if (name === "serve" || name === "dry-run") {
    if (rest.length === 0) return { name, config: file };
    const [prevFlag, prev] = rest;
    return rest.length === 2 && prevFlag === "--prev-config" && prev !== undefined ? { name, config: file, prev } : undefined;
  }
  if (name === "diff" && rest.length === 0) return { name, new: file };
  if (name === "diff" && rest.length === 1 && rest[0] !== undefined) return { name, old: file, new: rest[0] };
  if (name === "migrate-config" && rest.length === 0) return { name, config: file };
  return undefined;
}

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
  const command = parse(args);
  if (command === undefined) {
    io.err(USAGE);
    return 2;
  }
  try {
    switch (command.name) {
      case "diff":
        return await diff(command.old, command.new, io);
      case "migrate-config":
        return await migrate(command.config, io);
      case "dry-run":
      case "serve":
        return await start(command, io, deps);
    }
  } catch (error) {
    io.err(`${command.name}: ${error instanceof Error ? error.message : "failed"}`);
    return 1;
  }
}

/**
 * Prints every widening from OLD, or from an empty configuration, to NEW
 * and the ack accepting them, quoted so YAML keeps it a string (R64).
 */
async function diff(oldFile: string | undefined, newFile: string, io: Output): Promise<number> {
  const before = oldFile === undefined ? EMPTY_CONFIG : acceptedOf(await readConfigResolved(oldFile));
  const after = acceptedOf(await readConfigResolved(newFile));
  const result = diffConfigs(before, after);
  if (result.widenings.length === 0) {
    io.out("no widenings");
    return 0;
  }
  for (const widening of result.widenings) io.out(widening.text);
  io.out(`ack: "${result.hash}"`);
  return WIDENED;
}

/** Prints a 0.1 file rewritten in the access rules format, and nothing else on stdout (R30). */
async function migrate(file: string, io: Output): Promise<number> {
  const text = await readConfigText(file);
  const { legacyGrants } = parseConfig(text);
  if (legacyGrants === undefined) throw new Error("grants: absent; the file already uses access rules");
  io.out(migrateConfigText(text, legacyGrants).replace(/\n$/u, ""));
  return 0;
}

/**
 * What a start compares with: the accepted state (recorded on accept), an
 * empty configuration when stateDir holds none yet, `--prev-config`, or nothing.
 */
interface Baseline {
  readonly previous?: AcceptedConfig;
  readonly record: boolean;
  /** stateDir holds no accepted configuration: the first start, or a lost or repointed state. */
  readonly first?: boolean;
}

async function baseline(config: Config, prev: string | undefined, io: Output): Promise<Baseline> {
  if (config.stateDir !== undefined) {
    if (prev !== undefined) throw new Error("--prev-config: not used when the configuration sets stateDir");
    const previous = await readAccepted(config.stateDir);
    return previous === undefined ? { previous: EMPTY_CONFIG, record: true, first: true } : { previous, record: true };
  }
  if (prev !== undefined) return { previous: acceptedOf(await readConfigResolved(prev)), record: false };
  io.err("warning: no stateDir, so widening checks are off; set stateDir or pass --prev-config");
  return { record: false };
}

/** The widenings a start would need acknowledged, or undefined when it needs none (R64). */
function unacknowledged(config: Config, base: Baseline): RulesDiff | undefined {
  if (base.previous === undefined) return undefined;
  const change = diffConfigs(base.previous, acceptedOf(config));
  return change.widenings.length > 0 && config.ack !== change.hash ? change : undefined;
}

async function start(command: StartCommand, io: Output, deps: CliDeps): Promise<number> {
  const config = await deps.wiring.loadConfig(command.config);
  for (const warning of config.warnings) io.err(`warning: ${warning}`);
  const base = await baseline(config, command.prev, io);
  const pending = unacknowledged(config, base);
  if (command.name === "dry-run") {
    const report = await deps.wiring.dryRun(config);
    for (const path of report.servable) io.out(path);
    for (const [rule, count] of Object.entries(report.denied)) {
      io.out(`denied ${rule}: ${String(count)}`);
    }
    if (pending !== undefined) {
      for (const widening of pending.widenings) io.out(`widening ${widening.text}`);
      io.out(`start would refuse: set ack: "${pending.hash}"`);
    } else if (base.previous !== undefined) {
      io.out("start would accept the access rules");
    }
    return 0;
  }
  if (pending !== undefined) {
    for (const widening of pending.widenings) io.err(`widening ${widening.text}`);
    io.err(
      base.first === true
        ? `serve: stateDir holds no accepted configuration, so every allow and setting widens; review them (diff --config <file>) and set ack: "${pending.hash}"`
        : `serve: the configuration widens the last accepted one; review the widenings and set ack: "${pending.hash}"`,
    );
    return WIDENED;
  }
  const audit = await deps.wiring.audit(config);
  try {
    const view = await deps.wiring.tools(config, audit);
    try {
      await audit.append({ time: new Date().toISOString(), event: "config", bytes: 0, outcome: "ok", reason: "loaded" });
      // Recorded once everything but listening succeeded, so a refused start never records a configuration.
      if (base.record && config.stateDir !== undefined) await writeAccepted(config.stateDir, acceptedOf(config));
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
