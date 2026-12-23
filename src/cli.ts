#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Config, ToolName } from "./contracts.js";
import { acceptedOf, readAccepted, writeAccepted } from "./config/accepted.js";
import {
  type DescriptorStat,
  coinciding,
  configFileIdentity,
  fileIdentity,
  descriptorStat,
  type IdentityOf,
  locationOf,
  openConfig,
  parseConfig,
  placementProblem,
  readConfigResolved,
  readConfigText,
  withResolvedRoot,
} from "./config/config.js";
import { migrateConfigText } from "./config/migrate.js";
import { hostOf, type Host } from "./fs/host.js";
import { type AcceptedConfig, diffConfigs, EMPTY_CONFIG, type RulesDiff } from "./policy/diff.js";
import { auditAccess, callerOf, explain, explainOperands, formatAudit, formatExplanation, type Inspection } from "./policy/explain.js";
import { uploadExtensions } from "./upload/types.js";
import { ACTIONS } from "./policy/rules.js";
import { FileAccess } from "./view/access.js";
import { SOCKET_GROUP_REQUIRED, SOCKET_MODE_TOO_OPEN, socketGroupRequired, socketModeTooOpen } from "./http/listen.js";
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
  /** Stats a path for the `--prev-config` placement check; real stats when absent. */
  readonly identityOf?: IdentityOf;
  /** Stats the opened `--prev-config` for its owner check; the real descriptor stat when absent. */
  readonly ownerStat?: DescriptorStat;
  /** The host the vault commands judge; the running host when absent. */
  readonly host?: Host;
}

export const USAGE = [
  "usage: gummy-vault-mcp --version",
  "       gummy-vault-mcp serve --config <file> [--prev-config <file>]",
  "       gummy-vault-mcp dry-run --config <file> [--prev-config <file>]",
  "       gummy-vault-mcp diff --config [<old>] <new>   (no old: against an empty configuration, the first start's ack)",
  "       gummy-vault-mcp migrate-config --config <file>",
  "       gummy-vault-mcp explain --config <file> --as <principal | issuer subject> --action <action> --path <file> [--to <file>]",
  "       gummy-vault-mcp audit --config <file> --as <principal | issuer subject> [--list]",
  "exit: 0 ok; 1 error; 2 usage; 3 diff found widenings, or serve refused a widening without its ack",
].join("\n");

/** Exit code for widenings: `diff` found some, or a start refused them unacknowledged (R64). */
export const WIDENED = 3;

type StartCommand = { readonly name: "serve" | "dry-run"; readonly config: string; readonly prev?: string };

/** `--as`: a principal id, or an issuer and a subject. */
type As = readonly [string] | readonly [string, string];

type InspectCommand =
  | {
      readonly name: "explain";
      readonly config: string;
      readonly as: As;
      readonly action: ToolName;
      readonly path: string;
      readonly to?: string;
    }
  | { readonly name: "audit"; readonly config: string; readonly as: As; readonly list: boolean };

type Command =
  | StartCommand
  | InspectCommand
  | { readonly name: "diff"; readonly old?: string; readonly new: string }
  | { readonly name: "migrate-config"; readonly config: string };

/** Flags in any order, each once, each followed by its values up to the next flag; undefined on a stray value or a repeat. */
function flagsOf(args: readonly string[]): ReadonlyMap<string, readonly string[]> | undefined {
  const flags = new Map<string, string[]>();
  let values: string[] | undefined;
  for (const arg of args) {
    if (arg.startsWith("--")) {
      if (flags.has(arg)) return undefined;
      values = [];
      flags.set(arg, values);
    } else if (values === undefined) {
      return undefined;
    } else {
      values.push(arg);
    }
  }
  return flags;
}

function parseInspect(name: InspectCommand["name"], args: readonly string[]): InspectCommand | undefined {
  const flags = flagsOf(args);
  const known = name === "explain" ? ["--config", "--as", "--action", "--path", "--to"] : ["--config", "--as", "--list"];
  if (flags === undefined || [...flags.keys()].some((flag) => !known.includes(flag))) return undefined;
  const one = (flag: string): string | undefined => {
    const values = flags.get(flag);
    return values?.length === 1 ? values[0] : undefined;
  };
  const config = one("--config");
  const asValues = flags.get("--as") ?? [];
  const [first, second] = asValues;
  const as: As | undefined =
    first === undefined || asValues.length > 2 ? undefined : second === undefined ? [first] : [first, second];
  if (config === undefined || as === undefined) return undefined;
  if (name === "audit") {
    const list = flags.get("--list");
    return list === undefined || list.length === 0 ? { name, config, as, list: list !== undefined } : undefined;
  }
  const action = one("--action");
  const path = one("--path");
  const to = one("--to");
  if (action === undefined || path === undefined || !(ACTIONS as readonly string[]).includes(action)) return undefined;
  if (flags.has("--to") !== (to !== undefined) || (to !== undefined && action !== "move")) return undefined;
  return { name, config, as, action: action as ToolName, path, ...(to === undefined ? {} : { to }) };
}

function parse(args: readonly string[]): Command | undefined {
  if (args[0] === "explain" || args[0] === "audit") return parseInspect(args[0], args.slice(1));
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

/**
 * Why the vault commands (`serve`, `dry-run`, `explain`, `audit`) cannot run
 * on this host, or undefined (ADR-004 M0, W0): one line, before any file is read.
 */
function hostRefusal(host: Host): string | undefined {
  if (host.platform === "darwin") {
    return 'macOS is not supported until the native addon ships; see README "Platforms"';
  }
  if (host.platform === "win32") {
    return 'native Windows is not supported; run the server inside WSL 2 with the vault in the distro\'s own filesystem; see README "Platforms"';
  }
  if (host.platform !== "linux") {
    return `platform ${host.platform} is not supported; see README "Platforms"`;
  }
  if (host.wsl === "unknown") {
    return 'this WSL version is unsupported or unknown; run inside WSL 2 with its stock kernel; see README "Platforms"';
  }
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
  if (command.name !== "diff" && command.name !== "migrate-config") {
    const refusal = hostRefusal(deps.host ?? hostOf());
    if (refusal !== undefined) {
      io.err(`${command.name}: ${refusal}`);
      return 1;
    }
  }
  try {
    switch (command.name) {
      case "diff":
        return await diff(command.old, command.new, io);
      case "migrate-config":
        return await migrate(command.config, io);
      case "explain":
      case "audit":
        return await inspect(command, io, deps);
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
  const config = await readConfigResolved(newFile);
  warnServeRefuses(config, io);
  const result = diffConfigs(before, acceptedOf(config));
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
  const config = parseConfig(text);
  warnServeRefuses(config, io);
  const { legacyGrants } = config;
  if (legacyGrants === undefined) throw new Error("grants: absent; the file already uses access rules");
  io.out(migrateConfigText(text, legacyGrants).replace(/\n$/u, ""));
  return 0;
}

/** Warns, for a command that reads without starting, about a setting `serve` refuses (W31). */
function warnServeRefuses(config: Config, io: Output): void {
  if (socketModeTooOpen(config.http)) io.err(`warning: ${SOCKET_MODE_TOO_OPEN}`);
  if (socketGroupRequired(config.http)) io.err(`warning: ${SOCKET_GROUP_REQUIRED}`);
}

/**
 * `explain` and `audit` (R64): the server's vault, facts and rules for one
 * caller, read-only; no audit record, no accepted state, no network.
 */
async function inspect(command: InspectCommand, io: Output, deps: CliDeps): Promise<number> {
  if (command.name === "explain") explainOperands(command);
  const config = await deps.wiring.loadConfig(command.config);
  for (const warning of config.warnings) io.err(`warning: ${warning}`);
  const caller = callerOf(config.accessSource, command.as);
  const opened = await deps.wiring.inspect(config);
  try {
    const inspection = (allFacts: boolean): Inspection => ({
      vault: opened.vault,
      access: new FileAccess({ rules: config.access, source: opened.facts, maxContentBytes: config.bounds.fileBytes, allFacts }),
      types: config.types,
      uploads: uploadExtensions(config.types, config.uploadTypes),
      fileBytes: config.bounds.fileBytes,
      writes: config.writes,
    });
    if (command.name === "explain") {
      const explanation = await explain(inspection(true), {
        caller,
        action: command.action,
        path: command.path,
        ...(command.to === undefined ? {} : { to: command.to }),
      });
      for (const line of formatExplanation(explanation, config.access.propertyKeys)) io.out(line);
    } else {
      // The server's own facts: content only where a rule reads it.
      const report = await auditAccess(inspection(false), { caller, doc: config.accessSource });
      for (const line of formatAudit(report, caller, command.list)) io.out(line);
    }
    return 0;
  } finally {
    await opened.close();
  }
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

async function baseline(config: Config, configFile: string, prev: string | undefined, io: Output, deps: CliDeps): Promise<Baseline> {
  if (config.stateDir !== undefined) {
    if (prev !== undefined) throw new Error("--prev-config: not used when the configuration sets stateDir");
    const previous = await readAccepted(config.stateDir);
    return previous === undefined ? { previous: EMPTY_CONFIG, record: true, first: true } : { previous, record: true };
  }
  if (prev !== undefined) {
    const read = await openConfig(prev, deps.ownerStat ?? descriptorStat);
    const placement = await placementProblem(config.root, read, deps.identityOf);
    if (placement !== undefined) throw new Error(`--prev-config: ${placement}`);
    const same = coinciding([
      ["the configuration file", await locationOf(configFile), configFileIdentity(config) ?? (await fileIdentity(configFile))],
      ["audit.file", config.audit.file, await fileIdentity(config.audit.file)],
      ["audit.keyFile", config.audit.keyFile, await fileIdentity(config.audit.keyFile)],
      ["--prev-config", await locationOf(read.path), `${String(read.dev)}:${String(read.ino)}`],
    ]).find((problem) => problem.startsWith("--prev-config:"));
    if (same !== undefined) throw new Error(same);
    return { previous: acceptedOf(await withResolvedRoot(parseConfig(read.text))), record: false };
  }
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
  const base = await baseline(config, command.config, command.prev, io, deps);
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
    // After the report, as serve checks it after the widenings: the refusal exits 1 but hides nothing.
    await deps.wiring.checkWrites(config);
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
  // Before the audit log and key exist: a refusal leaves neither.
  await deps.wiring.checkWrites(config);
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
        // Recorded only once listening, so a failed start never records a configuration; a failed record stops the server.
        if (base.record && config.stateDir !== undefined) await writeAccepted(config.stateDir, acceptedOf(config));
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
