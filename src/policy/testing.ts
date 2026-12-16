/** Test support: FileFacts literals and identities for rule tests. Not used by the server. */
import type { FileFacts, Identity } from "../contracts.js";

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
