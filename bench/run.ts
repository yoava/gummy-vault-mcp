/**
 * TASK-003 AC-13 benchmark: builds the fixture vault, starts the tools the
 * way the server does (`wiring`), and times list and search under access
 * rules with property and tag limits. Linux only, as the resolver is.
 * Usage: npm run bench [-- --notes N --runs N --keep --profile --path-rules]
 * --path-rules swaps the rules for ones that read no content (0.1 shape).
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { parseArgs } from "node:util";
import type { Identity, ToolResult } from "../src/contracts.js";
import { wiring } from "../src/wiring.js";
import { breakdown } from "./breakdown.js";
import { profile } from "./profile.js";
import { ARCHIVE, buildFixture, COMMON_WORD, CRYPT, RARE_WORD } from "./fixture.js";

const ISSUER = "https://team.example.com";
const CALLERS = {
  owner: { issuer: ISSUER, subject: "owner" },
  agent: { issuer: ISSUER, subject: "agent" },
} as const satisfies Readonly<Record<string, Identity>>;
const TARGET_MS = 1000;

/** Rules that never read content: the 0.1 shape, for comparison. */
const PATH_RULES = `rules:
  - { id: owner-all,      files: { path: ["**"] },                  allow: { owner: ["*"] } }
  - { id: agent-read,     files: { path: ["**"] },                  allow: { agent: [list, search, read] } }
  - { id: archive-hidden, files: { path: ["/${ARCHIVE}/"] },        limit: {} }
`;

/** The ADR-003 example rules plus a tag limit and a property limit. */
const CONTENT_RULES = `selectors:
  sensitive:
    any:
      - { name: ["*sensitive*"] }
      - { property: { sensitive: true } }
rules:
  - { id: owner-all,      files: { path: ["**"] },                  allow: { owner: ["*"] } }
  - { id: agent-read,     files: { path: ["**"] },                  allow: { agent: [list, search, read] } }
  - { id: sensitive-ro,   files: sensitive,                         limit: { owner: [list, search, read] } }
  - { id: archive-hidden, files: { path: ["/${ARCHIVE}/"] },        limit: {} }
  - { id: crypt-names,    files: { gitCrypt: true },                limit: { owner: [list] } }
  - { id: private-hidden, files: { tag: [private] },                limit: {} }
  - { id: drafts-owner,   files: { property: { status: draft } },   limit: { owner: [list, search, read, edit] } }
  - { id: no-agent-moves, files: { path: ["**"] },                  deny:  { agent: [move, delete] } }
`;

function configText(dir: string, root: string, rules: string): string {
  return `root: ${root}
audit:
  file: ${join(dir, "state", "audit.jsonl")}
  keyFile: ${join(dir, "state", "audit.key")}
http:
  socket: ${join(dir, "state", "mcp.sock")}
cloudflare:
  teamDomain: ${ISSUER}
  audience: example-audience
principals:
  owner: { issuer: ${ISSUER}, subject: owner }
  agent: { issuer: ${ISSUER}, subject: agent }
roles:
  everyone: [owner, agent]
${rules}`;
}

interface Stats {
  readonly runs: number;
  readonly p50: number;
  readonly p95: number;
  readonly max: number;
}

/** Nearest-rank percentiles, in milliseconds. */
function stats(samples: readonly number[]): Stats {
  const sorted = [...samples].sort((a, b) => a - b);
  const rank = (p: number): number => sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)] ?? Number.NaN;
  return { runs: sorted.length, p50: rank(0.5), p95: rank(0.95), max: rank(1) };
}

async function timed<T>(call: () => Promise<ToolResult<T>>): Promise<{ ms: number; value: T }> {
  const start = performance.now();
  const result = await call();
  const ms = performance.now() - start;
  if (!result.ok) throw new Error(`call failed: ${result.outcome} ${result.message}`);
  return { ms, value: result.value };
}

async function repeat<T>(runs: number, call: () => Promise<ToolResult<T>>): Promise<{ stats: Stats; value: T }> {
  const samples: number[] = [];
  let last: T | undefined;
  for (let i = 0; i < runs; i++) {
    const { ms, value } = await timed(call);
    samples.push(ms);
    last = value;
  }
  if (last === undefined) throw new Error("no runs");
  return { stats: stats(samples), value: last };
}

const mib = (n: number): number => Math.round((n / (1024 * 1024)) * 10) / 10;
const ms = (n: number): string => n.toFixed(1);

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      notes: { type: "string", default: "10000" },
      runs: { type: "string", default: "30" },
      keep: { type: "boolean", default: false },
      profile: { type: "boolean", default: false },
      "path-rules": { type: "boolean", default: false },
    },
  });
  const notes = Number(values.notes);
  const runs = Number(values.runs);
  if (!Number.isSafeInteger(notes) || notes < 200 || !Number.isSafeInteger(runs) || runs < 1) {
    throw new Error("--notes must be an integer of at least 200 and --runs a positive integer");
  }
  const dir = await mkdtemp(join(tmpdir(), "gvm-bench-"));
  try {
    const buildStart = performance.now();
    const fixture = await buildFixture(dir, { notes });
    const buildMs = performance.now() - buildStart;
    await mkdir(join(dir, "state"), { mode: 0o700 });
    const configFile = join(dir, "config.yaml");
    await writeFile(configFile, configText(dir, fixture.root, values["path-rules"] ? PATH_RULES : CONTENT_RULES));

    const config = await wiring.loadConfig(configFile);
    const audit = await wiring.audit(config);
    const startStart = performance.now();
    const opened = await wiring.tools(config, audit);
    const startMs = performance.now() - startStart;
    const rows: string[][] = [];
    const checks: string[] = [];
    const profiles: string[] = [];
    let memory: NodeJS.MemoryUsage;
    try {
      const { tools } = opened;
      for (const [index, [name, caller]] of Object.entries(CALLERS).entries()) {
        const list = () => tools.list(caller, {});
        const cold = await timed(list);
        const listed = new Set(cold.value.entries.map((entry) => entry.path));
        checks.push(
          `${name}: root lists ${String(listed.size)} folders; ${ARCHIVE} ${listed.has(ARCHIVE) ? "shown" : "hidden"}; ${CRYPT} ${listed.has(CRYPT) ? "shown" : "hidden"}`,
        );
        for (let i = 0; i < 2; i++) await timed(list);
        const warm = await repeat(runs, list);
        const common = await repeat(runs, () => tools.search(caller, { query: COMMON_WORD }));
        const rare = await repeat(runs, () => tools.search(caller, { query: RARE_WORD }));
        checks.push(`${name}: "${COMMON_WORD}" ${String(common.value.hits.length)} hits; "${RARE_WORD}" ${String(rare.value.hits.length)} hits`);
        // Only the first caller's first list meets an empty facts cache.
        rows.push([name, index === 0 ? "list / (cold)" : "list / (first call)", "1", ms(cold.ms), ms(cold.ms), ms(cold.ms)]);
        for (const [label, result] of [
          ["list / (warm)", warm],
          [`search "${COMMON_WORD}" (warm)`, common],
          [`search "${RARE_WORD}" (warm)`, rare],
        ] as const) {
          rows.push([name, label, String(result.stats.runs), ms(result.stats.p50), ms(result.stats.p95), ms(result.stats.max)]);
          if (result.stats.p95 >= TARGET_MS) checks.push(`MISS: ${name} ${label} p95 ${ms(result.stats.p95)} ms`);
        }
      }
      (globalThis as { gc?: () => void }).gc?.();
      memory = process.memoryUsage();
      if (values.profile) {
        const caller = CALLERS.owner;
        profiles.push(...(await profile("owner warm list", () => tools.list(caller, {}))));
        profiles.push(...(await profile(`owner search "${COMMON_WORD}"`, () => tools.search(caller, { query: COMMON_WORD }))));
        profiles.push(...(await profile(`owner search "${RARE_WORD}"`, () => tools.search(caller, { query: RARE_WORD }))));
      }
    } finally {
      await opened.close();
      await audit.close();
    }

    const out = [
      `fixture: ${String(fixture.notes)} notes, ${String(fixture.folders)} folders, ${String(mib(fixture.bytes))} MiB; built in ${ms(buildMs)} ms`,
      `classes: ${JSON.stringify(fixture.counts)}`,
      `node ${process.version}, ${process.platform}/${process.arch}; ${values["path-rules"] ? "path-only" : "content"} rules; tools started in ${ms(startMs)} ms`,
      "",
      "| caller | call | runs | p50 ms | p95 ms | max ms |",
      "| --- | --- | --- | --- | --- | --- |",
      ...rows.map((row) => `| ${row.join(" | ")} |`),
      "",
      `memory with caches warm${"gc" in globalThis ? ", after gc" : ""}: rss ${String(mib(memory.rss))} MiB, heap used ${String(mib(memory.heapUsed))} MiB, external ${String(mib(memory.external))} MiB`,
      ...checks,
      checks.some((line) => line.startsWith("MISS")) ? "AC-13: FAIL" : `AC-13: PASS (every warm p95 under ${String(TARGET_MS)} ms)`,
    ];
    if (values.profile) profiles.push(...(await breakdown(config)));
    if (profiles.length > 0) out.splice(out.length - 1, 0, ...profiles);
    process.stdout.write(`${out.join("\n")}\n`);
    if (out.at(-1) === "AC-13: FAIL") process.exitCode = 1;
  } finally {
    if (values.keep) process.stdout.write(`kept ${dir}\n`);
    else await rm(dir, { recursive: true, force: true });
  }
}

await main();
