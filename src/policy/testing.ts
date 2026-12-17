/** Test support: FileFacts literals, identities, compiled rules and a facts source. Not used by the server. */
import type { AccessRules, FileFacts, Grant, Identity } from "../contracts.js";
import { migrateGrants } from "../config/migrate.js";
import type { FactsSource } from "../view/access.js";
import { contentFacts, pathFacts, type Coverage, type FactsEntry, type FactsResult } from "./facts.js";
import { loadRules } from "./rules.js";

export const ISSUER = "https://team.example.com";

export function bySubject(subject: string): Identity {
  return { issuer: ISSUER, subject };
}

export function byEmail(email: string, subject = `sub-${email}`): Identity {
  return { issuer: ISSUER, subject, email };
}

/**
 * Known, empty facts for a file at `path` (a folder when it ends in "/"),
 * extension taken from the name; `over` replaces any of them.
 */
export function facts(path: string, over: Partial<Omit<FileFacts, "path" | "kind">> = {}): FileFacts {
  const folder = path.endsWith("/");
  const rel = folder ? path.slice(0, -1) : path;
  const name = rel.slice(rel.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return {
    path: rel,
    kind: folder ? "folder" : "file",
    extension: folder || dot <= 0 ? undefined : name.slice(dot + 1).toLowerCase(),
    properties: new Map(),
    tags: new Set(),
    gitCryptCovered: false,
    encrypted: false,
    ...over,
  };
}

/** Frontmatter properties as parsed YAML values. */
export function props(values: Record<string, unknown>): ReadonlyMap<string, unknown> {
  return new Map(Object.entries(values));
}

/** Compiles a rules document; throws naming every problem. */
export function rulesOf(document: unknown): AccessRules {
  const loaded = loadRules(document);
  if (!loaded.ok) throw new Error(loaded.problems.join("\n"));
  return loaded.rules;
}

/** 0.1 grants converted as a 0.1 configuration file is at load (R30, AC-12). */
export function rulesFromGrants(grants: readonly Grant[]): AccessRules {
  const migration = migrateGrants(grants);
  if (!migration.ok) throw new Error(migration.problems.join("\n"));
  return rulesOf(migration.rules);
}

/**
 * Facts computed from the bytes on every call, no cache; coverage from
 * `covered` (default: nothing covered). Records how many facts calls and
 * file reads it served.
 */
export class FakeFacts implements FactsSource {
  calls = 0;
  reads = 0;
  constructor(
    private readonly covered: (rel: string) => boolean | undefined = () => false,
    private readonly maxBytes = 1_000_000,
  ) {}

  async facts(entries: readonly FactsEntry[]): Promise<FactsResult> {
    this.calls++;
    const out: FileFacts[] = [];
    for (const entry of entries) {
      const path = pathFacts(entry.rel, entry.kind);
      const gitCryptCovered = this.covered(path.path);
      if (entry.kind === "folder") {
        out.push({ ...path, properties: new Map(), tags: new Set(), encrypted: false, gitCryptCovered });
        continue;
      }
      this.reads++;
      out.push({ ...path, ...contentFacts(await entry.read(), entry.markdown, this.maxBytes), gitCryptCovered });
    }
    return { facts: out, probeError: undefined };
  }

  coverage(rels: readonly string[]): Promise<Coverage> {
    return Promise.resolve({ covered: new Map(rels.map((rel) => [rel, this.covered(rel)])), probeError: undefined });
  }
}
