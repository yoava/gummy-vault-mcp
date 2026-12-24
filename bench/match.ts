/**
 * Times the search matching stage alone, on any platform: every note of a
 * generated vault matched against a few queries, by the 0.4.0 line-by-line
 * matcher (copied below) and by `collectHits`, and checks both give the same
 * hits; then single large notes with a hit limit: a mostly ASCII note
 * with one multi-step letter, a note of empty lines, and a non-Latin note
 * that reaches its limit. Excludes the walk, access decisions and reads,
 * which `run.ts` times end to end on Linux.
 *
 * Usage: tsc -p bench/tsconfig.json && node tmp/bench/bench/match.js [--notes N --runs N]
 */
import { readdir, readFile, rm, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { isDeepStrictEqual, parseArgs } from "node:util";
import type { SearchHit } from "../src/contracts.js";
import { fold } from "../src/view/fold.js";
import { collectHits } from "../src/view/match.js";
import { buildFixture, COMMON_WORD, RARE_WORD } from "./fixture.js";

const NO_LIMIT = Number.MAX_SAFE_INTEGER;
const QUERIES = [COMMON_WORD, RARE_WORD, "#topic/", "nowhere-in-the-vault"];

/** Large single notes: name, text, query, limit. */
const LARGE: readonly (readonly [string, () => string, string, number])[] = [
  ["8 MiB ASCII, one ẞ", () => `${`${"a".repeat(100)}\n`.repeat(80_000)}ẞ\nx`, "x", 50],
  ["8 MiB of empty lines", () => `X\n${"\n".repeat(8_388_606)}`, "x", 50],
  ["8 MiB Cyrillic, limit 1000", () => `${"привет мир ".repeat(9)}\n`.repeat(40_000), "мир", 1000],
];

/** The 0.4.0 matcher: every line folded, whether or not the file holds the query. */
function lineByLine(rel: string, text: string, needle: string, hits: SearchHit[], limit: number): void {
  const lines = text.split("\n");
  for (let index = 0; index < lines.length && hits.length < limit; index++) {
    const raw = lines[index] ?? "";
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (fold(line).includes(needle)) {
      hits.push({ path: rel, line: index + 1, snippet: Array.from(line.trim().slice(0, 400)).slice(0, 200).join("") });
    }
  }
}

type Matcher = typeof collectHits;

function scan(notes: readonly (readonly [string, string])[], needle: string, match: Matcher): SearchHit[] {
  const hits: SearchHit[] = [];
  for (const [rel, text] of notes) match(rel, text, needle, hits, NO_LIMIT);
  return hits;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

function timed(runs: number, act: () => unknown): number {
  const times: number[] = [];
  for (let run = 0; run < runs; run++) {
    const start = performance.now();
    act();
    times.push(performance.now() - start);
  }
  return median(times);
}

async function notesUnder(root: string): Promise<[string, string][]> {
  const found: [string, string][] = [];
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
    const path = join(entry.parentPath, entry.name);
    found.push([path.slice(root.length + 1), await readFile(path, "utf8")]);
  }
  return found.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { notes: { type: "string", default: "10000" }, runs: { type: "string", default: "7" } } });
  const runs = Number(values.runs);
  const dir = await mkdtemp(join(tmpdir(), "gvm-match-"));
  try {
    const fixture = await buildFixture(dir, { notes: Number(values.notes) });
    const notes = await notesUnder(fixture.root);
    const mib = notes.reduce((sum, [, text]) => sum + Buffer.byteLength(text), 0) / 2 ** 20;
    console.log(`${String(notes.length)} notes, ${mib.toFixed(1)} MiB; node ${process.version}, ${process.platform}/${process.arch}; median of ${String(runs)} runs`);
    console.log("query | hits | 0.4.0 ms | now ms | same hits");
    let same = true;
    for (const query of QUERIES) {
      const needle = fold(query);
      const before = scan(notes, needle, lineByLine);
      const after = scan(notes, needle, collectHits);
      const equal = isDeepStrictEqual(before, after);
      same &&= equal;
      const old = timed(runs, () => scan(notes, needle, lineByLine));
      const now = timed(runs, () => scan(notes, needle, collectHits));
      console.log(`${query} | ${String(after.length)} | ${old.toFixed(0)} | ${now.toFixed(0)} | ${equal ? "yes" : "NO"}`);
    }
    console.log("large note | hits | 0.4.0 ms | now ms | same hits");
    for (const [name, make, query, limit] of LARGE) {
      const text = make();
      const needle = fold(query);
      const run = (match: Matcher): SearchHit[] => {
        const hits: SearchHit[] = [];
        match("large.md", text, needle, hits, limit);
        return hits;
      };
      const after = run(collectHits);
      const equal = isDeepStrictEqual(run(lineByLine), after);
      same &&= equal;
      const old = timed(runs, () => run(lineByLine));
      const now = timed(runs, () => run(collectHits));
      console.log(`${name} | ${String(after.length)} | ${old.toFixed(0)} | ${now.toFixed(0)} | ${equal ? "yes" : "NO"}`);
    }
    if (!same) process.exitCode = 1;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

await main();
