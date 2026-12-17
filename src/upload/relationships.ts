import type { Refusal } from "./refusal.js";
import { attribute, startTags } from "./xml.js";

const NOT_RASTER: Refusal = { code: "embedded-object", message: "embeds an object that is not a raster image" };
const ACTIVEX: Refusal = { code: "activex", message: "contains ActiveX controls" };
const MACRO: Refusal = { code: "macro", message: "contains a VBA macro project" };
/** Relationship types (last segment, lowercase) whose target a reader runs or embeds, wherever the part sits. */
export const OBJECT_TYPES: ReadonlyMap<string, Refusal> = new Map([
  ["oleobject", NOT_RASTER],
  ["package", NOT_RASTER],
  ["afchunk", NOT_RASTER],
  ["control", ACTIVEX],
  ["activexcontrol", ACTIVEX],
  ["activexcontrolbinary", ACTIVEX],
  ["vbaproject", MACRO],
  ["vbaprojectsignature", MACRO],
  ["wordvbadata", MACRO],
]);

/** One `Relationship` of an OPC `.rels` part. */
export interface Relationship {
  readonly id: string;
  /** The type's last segment, lowercase. */
  readonly kind: string;
  /** Whether `TargetMode` is anything but `Internal`. */
  readonly external: boolean;
  readonly target: string;
}

/** The relationships of a `.rels` part (see `xmlText`); undefined when a `Relationship` tag does not parse. */
export function readRelationships(text: string): Relationship[] | undefined {
  return startTags(text, "relationship")?.map((attributes) => {
    const mode = attribute(attributes, "targetmode");
    const type = (attribute(attributes, "type") ?? "").trim().toLowerCase();
    return {
      id: (attribute(attributes, "id") ?? "").trim(),
      kind: type.slice(type.lastIndexOf("/") + 1),
      external: mode !== undefined && mode.trim().toLowerCase() !== "internal",
      target: attribute(attributes, "target") ?? "",
    };
  });
}

/** The part a `.rels` part describes, lowercased: `a/_rels/b.xml.rels` is `a/b.xml`, `_rels/.rels` the package (""). */
export function sourceOf(rels: string): string | undefined {
  const match = /^((?:.*\/)?)_rels\/([^/]*)\.rels$/u.exec(rels.toLowerCase());
  return match === null ? undefined : `${match[1] ?? ""}${match[2] ?? ""}`;
}

/**
 * A relative reference resolved against `base` (a folder path, "" or
 * ending in "/") to a lowercased package path; undefined unless it stays
 * inside the package: no leading `/` or `\`, no backslash, no scheme, no
 * empty segment and no `..` above the root, percent escapes decoded.
 */
export function resolveInside(base: string, reference: string): string | undefined {
  let decoded: string;
  try {
    decoded = decodeURIComponent(reference);
  } catch {
    return undefined;
  }
  for (const text of [reference, decoded]) {
    if (text === "" || /^[/\\]/u.test(text) || text.includes("\\") || /^[a-z][a-z0-9+.-]*:/iu.test(text)) return undefined;
  }
  const path: string[] = [];
  for (const segment of `${base}${decoded}`.split("/")) {
    if (segment === "") return undefined;
    if (segment === ".") continue;
    if (segment === "..") {
      if (path.pop() === undefined) return undefined;
      continue;
    }
    path.push(segment);
  }
  return path.length === 0 ? undefined : path.join("/").toLowerCase();
}
