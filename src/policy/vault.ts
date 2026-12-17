import type { Config, OpenedFile, RuleType, Vault, Verdict } from "../contracts.js";
import { segmentsOf, type StatusResolver } from "../resolver/resolver.js";
import { hasGitCryptHeader } from "./facts.js";
import { parseRel } from "../view/path.js";

/** Media types served as decoded text; every other configured type is served as bytes. */
export function isTextType(mediaType: string): boolean {
  return mediaType.startsWith("text/") || mediaType === "application/json" || mediaType.endsWith("+json");
}

/** Extension of the last segment as the name spells it, or undefined when it has none. */
export function spelledExtension(name: string): string | undefined {
  const dot = name.lastIndexOf(".");
  return dot <= 0 || dot === name.length - 1 ? undefined : name.slice(dot + 1);
}

/** Lowercase extension of the last segment, or undefined when it has none. */
export function extensionOf(name: string): string | undefined {
  return spelledExtension(name)?.toLowerCase();
}

/** Media type configured for the extension of `rel`'s last segment, or undefined. */
export function mediaTypeOf(types: Config["types"], rel: string): string | undefined {
  const extension = extensionOf(rel.slice(rel.lastIndexOf("/") + 1));
  return extension !== undefined && Object.hasOwn(types, extension) ? types[extension] : undefined;
}

/** True when `rel` has a configured text type; search opens only these, never images or PDFs. */
export function isTextPath(types: Config["types"], rel: string): boolean {
  const mediaType = mediaTypeOf(types, rel);
  return mediaType !== undefined && isTextType(mediaType);
}

/**
 * Vault for release 0.1 (R3, R9): dot segments and types outside
 * `config.types` are denied; every other rule of the deny policy is P2.
 */
export class TypeVault implements Vault {
  constructor(
    private readonly config: Pick<Config, "types">,
    private readonly resolver: StatusResolver,
  ) {}

  pathRule(rel: string): RuleType | undefined {
    return this.folderRule(rel) ?? (mediaTypeOf(this.config.types, rel) === undefined ? "type" : undefined);
  }

  folderRule(rel: string): RuleType | undefined {
    const segments = segmentsOf(rel);
    if (segments === undefined) return "outside-root";
    return segments.some((segment) => segment.startsWith(".")) ? "dot" : undefined;
  }

  async get(rel: string, maxBytes: number): Promise<Verdict> {
    try {
      const rule = this.pathRule(rel);
      if (rule !== undefined) return { servable: false, rule };
      const status = await this.resolver.openStatus(rel, maxBytes);
      return status.ok ? this.judge(status.file) : { servable: false, rule: status.reason };
    } catch {
      return { servable: false, rule: "unparseable" };
    }
  }

  judge(file: OpenedFile): Verdict {
    const { rel, bytes, stat } = file;
    const rule = this.pathRule(rel);
    if (rule !== undefined) return { servable: false, rule };
    const mediaType = mediaTypeOf(this.config.types, rel);
    if (mediaType === undefined) return { servable: false, rule: "type" };
    // Ciphertext is judged before decoding, so it stays listable whatever its bytes (R6); its text is never served.
    if (!isTextType(mediaType) || hasGitCryptHeader(bytes)) return { servable: true, rel, mediaType, bytes, stat };
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      return { servable: false, rule: "unparseable" };
    }
    return { servable: true, rel, mediaType, text, bytes, stat };
  }

  async *candidates(): AsyncIterable<string> {
    for await (const rel of this.resolver.walk(() => false)) {
      // A name the caller could never ask for (parseRel refuses it) is never a candidate.
      if (parseRel(rel) === rel && this.pathRule(rel) === undefined) yield rel;
    }
  }
}
