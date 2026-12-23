/** Test support: FileFacts literals, identities, compiled rules and a facts source. Not used by the server. */
import type { AccessRules, Config, FileFacts, Grant, Identity } from "../contracts.js";
import { parseConfig } from "../config/config.js";
import { migrateGrants } from "../config/migrate.js";
import type { FactsSource } from "../view/access.js";
import type { CryptGuard } from "../view/write-view.js";
import { contentFacts, pathFacts, type Coverage, type FactsEntry, type FactsResult, type WriteRisk } from "./facts.js";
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

/** A git-crypt guard answering each path from `risk` (default: no path is at risk), under one filter unless `filter` names another, recording the paths asked. */
export function fakeCrypt(
  risk: (rel: string) => WriteRisk = () => "none",
  ignored: (rel: string) => boolean = () => false,
  filter: (rel: string) => string = () => "git-crypt",
): CryptGuard & { readonly asked: string[]; readonly askedIgnored: string[] } {
  const asked: string[] = [];
  const askedIgnored: string[] = [];
  return {
    asked,
    askedIgnored,
    filterOf: (rels) =>
      Promise.resolve(new Map(rels.map((rel) => [rel, risk(rel) === "unknown" ? undefined : risk(rel) === "none" ? "" : filter(rel)]))),
    ignored: (rels) => {
      askedIgnored.push(...rels);
      return Promise.resolve(new Set(rels.filter(ignored)));
    },
    writeRisk: (rels) => {
      asked.push(...rels);
      return Promise.resolve(new Map(rels.map((rel) => [rel, risk(rel)])));
    },
  };
}

/** The ADR-003 example configuration, the `agents` role its deny names with an allow, and a deny for R63. */
const FIXTURE_RULES = `principals:
  owner-login: { issuer: ${ISSUER}, email: alice@example.com }
  assistant: { issuer: ${ISSUER}, subject: assistant-1 }
roles:
  owner: [owner-login]
  agents: [assistant]
selectors:
  sensitive:
    any:
      - { name: ["*sensitive*"] }
      - { property: { sensitive: true } }
rules:
  - { id: owner-all, files: { path: ["**"] }, allow: { owner: ["*"] } }
  - { id: sensitive-ro, files: sensitive, limit: { owner: [list, search, read] } }
  - { id: archive-hidden, files: { path: ["/archive/"] }, limit: {} }
  - { id: crypt-names, files: { gitCrypt: true }, limit: { owner: [list] } }
  - { id: no-agent-moves, files: { path: ["**"] }, deny: { agents: [move, delete] } }
  - { id: agents-notes, files: { path: ["/notes/"] }, allow: { agents: ["*"] } }
  - { id: assistant-no-drafts, files: { path: ["/drafts/"] }, deny: { agents: [read] } }
`;

export function fixtureConfig(root: string, rules = FIXTURE_RULES): Config {
  return parseConfig(`root: ${root}
audit: { file: /var/lib/audit.jsonl, keyFile: /etc/audit.key }
http: { socket: /run/mcp.sock }
cloudflare: { teamDomain: "https://example.cloudflareaccess.com", audience: example }
writes: true
${rules}`);
}

const text = (value: string): Uint8Array => new TextEncoder().encode(value);
const CIPHERTEXT = new Uint8Array([0, 0x47, 0x49, 0x54, 0x43, 0x52, 0x59, 0x50, 0x54, 0, 1]);

/** Bodies hold SECRET-BODY so a test can prove no content is printed. */
export function fixtureFiles(): Record<string, Uint8Array> {
  return {
    "archive/x.md": text("SECRET-BODY-archive"),
    "drafts/d.md": text("SECRET-BODY-draft"),
    "img.png": new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
    "notes/a.md": text("SECRET-BODY-plain #topic"),
    "notes/b.md": text("---\nsensitive: true\ntitle: SECRET-TITLE\n---\nSECRET-BODY-b\n"),
    "notes/bad.md": text("---\nsensitive: [\n---\nSECRET-BODY-bad\n"),
    "notes/my-sensitive.md": text("SECRET-BODY-named"),
    "vault.md": CIPHERTEXT,
    ".obsidian/app.json": text("{}"),
    "tool.exe": text("x"),
  };
}

/** Every Unicode scalar value. */
export function* codePoints(): Generator<string> {
  for (let c = 0; c <= 0x10ffff; c += 1) if (c < 0xd800 || c > 0xdfff) yield String.fromCodePoint(c);
}

/** Every NFC string reachable from `text` by upper- and lowercasing, the text itself excluded. */
export function caseVariants(text: string): ReadonlySet<string> {
  const seen = new Set([text]);
  const pending = [text];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    for (const variant of [next.toLowerCase(), next.toUpperCase()].map((s) => s.normalize("NFC"))) {
      if (!seen.has(variant)) {
        seen.add(variant);
        pending.push(variant);
      }
    }
  }
  seen.delete(text);
  return seen;
}

/** Every Default_Ignorable_Code_Point: the code points a Linux casefold folder drops from a name. */
export function ignorables(): readonly string[] {
  return [...codePoints()].filter((c) => /\p{Default_Ignorable_Code_Point}/u.test(c));
}
