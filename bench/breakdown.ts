/**
 * Where a warm list or search spends its time: each stage the views run,
 * timed alone over every note, from the same components `wiring` builds.
 */
import { performance } from "node:perf_hooks";
import type { Config, Verdict } from "../src/contracts.js";
import { FactStore, type FactsEntry } from "../src/policy/facts.js";
import { TypeVault } from "../src/policy/vault.js";
import { LinuxResolver } from "../src/resolver/resolver.js";

type Servable = Extract<Verdict, { servable: true }>;

const CONCURRENCY = 16;

async function time<T>(call: () => Promise<T>): Promise<{ ms: number; value: T }> {
  const start = performance.now();
  const value = await call();
  return { ms: performance.now() - start, value };
}

const entryOf = (file: Servable): FactsEntry => ({
  kind: "file",
  rel: file.rel,
  stat: file.stat,
  markdown: file.mediaType === "text/markdown",
  read: () => Promise.resolve(file.bytes),
});

export async function breakdown(config: Config): Promise<string[]> {
  const resolver = await LinuxResolver.create(config.root);
  try {
    const vault = new TypeVault(config, resolver);
    const facts = new FactStore({ root: config.root, maxContentBytes: config.bounds.fileBytes });
    const max = config.bounds.fileBytes;
    const walk = await time(async () => {
      const rels: string[] = [];
      for await (const rel of vault.candidates()) rels.push(rel);
      return rels;
    });
    const rels = walk.value;
    const open = await time(async () => {
      const files: Servable[] = [];
      for (const rel of rels) {
        const verdict = await vault.get(rel, max);
        if (verdict.servable) files.push(verdict);
      }
      return files;
    });
    const files = open.value;
    const parallel = await time(async () => {
      let next = 0;
      const worker = async (): Promise<void> => {
        while (next < rels.length) {
          const rel = rels[next++];
          if (rel !== undefined) await vault.get(rel, max);
        }
      };
      await Promise.all(Array.from({ length: CONCURRENCY }, worker));
    });
    const cold = await time(() => facts.facts(files.map(entryOf)));
    const batched = await time(() => facts.facts(files.map(entryOf)));
    const coverage = await time(() => facts.coverage(rels));
    const single = await time(async () => {
      for (const file of files) await facts.facts([entryOf(file)]);
    });
    const each = (ms: number): string => `${ms.toFixed(0)} ms (${((1000 * ms) / Math.max(1, rels.length)).toFixed(0)} us/note)`;
    return [
      `breakdown over ${String(rels.length)} notes:`,
      `  walk candidates:                       ${each(walk.ms)}`,
      `  open and judge each, one at a time:    ${each(open.ms)}`,
      `  open and judge each, ${String(CONCURRENCY)} at a time:     ${each(parallel.ms)}`,
      `  facts, cold, one batch:                ${each(cold.ms)}`,
      `  facts, warm, one batch:                ${each(batched.ms)}`,
      `  coverage, warm, one batch:             ${each(coverage.ms)}`,
      `  facts, warm, one call per note:        ${each(single.ms)}`,
    ];
  } finally {
    await resolver.close();
  }
}
