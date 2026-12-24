import type { Refusal } from "./refusal.js";
import { attribute, localName, repeatsLocal, startTags, tags, type Tag } from "./xml.js";

const NOT_RASTER: Refusal = { code: "embedded-object", message: "embeds an object that is not a raster image" };
const ACTIVEX: Refusal = { code: "activex", message: "contains ActiveX controls" };
const MACRO: Refusal = { code: "macro", message: "contains a VBA macro project" };
const MACRO_SHEET: Refusal = { code: "macro", message: "contains Excel 4.0 macro sheets" };
/** An Office add-in: a web extension or its task pane, which loads code from a store. */
export const ADD_IN: Refusal = { code: "add-in", message: "contains an Office add-in" };
/** A spreadsheet's link to another workbook, or to a DDE or OLE source through one. */
const EXTERNAL_WORKBOOK: Refusal = { code: "dde", message: "links external workbooks" };
/** A spreadsheet's connection or query table: it fetches data from outside the file. */
export const EXTERNAL_DATA: Refusal = { code: "external-data", message: "connects to external data" };

/**
 * Relationship types (last segment, lowercase) whose target a reader runs,
 * embeds or loads from elsewhere, wherever the part sits. `package` is
 * not one: an embedded workbook or document is checked in its own right.
 */
export const OBJECT_TYPES: ReadonlyMap<string, Refusal> = new Map([
  ["oleobject", NOT_RASTER],
  ["afchunk", NOT_RASTER],
  ["control", ACTIVEX],
  ["activexcontrol", ACTIVEX],
  ["activexcontrolbinary", ACTIVEX],
  ["vbaproject", MACRO],
  ["vbaprojectsignature", MACRO],
  ["wordvbadata", MACRO],
  ["xlmacrosheet", MACRO_SHEET],
  ["xlintlmacrosheet", MACRO_SHEET],
  ["webextension", ADD_IN],
  ["webextensiontaskpanes", ADD_IN],
  ["attachedtemplate", { code: "external-link", message: "links an external template or object" }],
  ["externallink", EXTERNAL_WORKBOOK],
  ["externallinkpath", EXTERNAL_WORKBOOK],
  ["externallinklong", EXTERNAL_WORKBOOK],
  ["connections", EXTERNAL_DATA],
  ["querytable", EXTERNAL_DATA],
]);

/** Schemes a hyperlink may use: web pages and mail. */
const LINK_SCHEMES = new Set(["http", "https", "mailto"]);

/**
 * Whether a hyperlink target is a web or mail link or stays local, in the
 * raw text and with percent escapes decoded, once white space and control
 * characters go (as a URL parser drops them): a scheme, whatever comes
 * before a ":" that precedes the first "/", "?" or "#", must be http,
 * https or mailto, so `javascript:`, `file:`, `macro:`, `.uno:` and
 * drive letters fail; a target without one must not start with a slash or
 * backslash, a network or root path. A fragment passes. With `relative`
 * false (an external relationship, which a reader resolves against the
 * file's own location), only a fragment may lack a scheme.
 */
export function isSafeLink(target: string, relative = true): boolean {
  const forms = [target];
  try {
    forms.push(decodeURIComponent(target));
  } catch {
    // A stray "%" leaves only the raw text to check.
  }
  return forms.every((form) => {
    const plain = form.replace(/[\0-\x20\x7f]/gu, "");
    const colon = plain.indexOf(":");
    const end = ["/", "?", "#"].reduce((first, mark) => {
      const at = plain.indexOf(mark);
      return at === -1 ? first : Math.min(first, at);
    }, plain.length);
    if (colon !== -1 && colon < end) return LINK_SCHEMES.has(plain.slice(0, colon).toLowerCase());
    return relative ? !plain.startsWith("/") && !plain.startsWith("\\") : plain.startsWith("#");
  });
}

/** One `Relationship` of an OPC `.rels` part. */
export interface Relationship {
  readonly id: string;
  /** The type's last segment, lowercase. */
  readonly kind: string;
  /** Whether `TargetMode` is anything but `Internal`. */
  readonly external: boolean;
  readonly target: string;
}

const RELATIONSHIP_ATTRIBUTES: ReadonlySet<string> = new Set(["id", "type", "target", "targetmode"]);
/** The namespace of an OPC relationship part's elements. */
const OPC_RELATIONSHIPS = "http://schemas.openxmlformats.org/package/2006/relationships";

/** Whether a root tag is `Relationships` in the OPC relationships namespace, declared on itself as the root has no parent. */
function isOpcRoot(root: Tag): boolean {
  const colon = root.name.indexOf(":");
  const declaration = colon === -1 ? "xmlns" : `xmlns:${root.name.slice(0, colon).toLowerCase()}`;
  return localName(root.name) === "Relationships" && root.attributes.get(declaration) === OPC_RELATIONSHIPS;
}

/** The relationships of a `.rels` part (see `xmlText`); undefined when its root element is not `Relationships` in the OPC relationships namespace, or a `Relationship` tag does not parse or repeats an attribute it is read by under two prefixes. */
export function readRelationships(text: string): Relationship[] | undefined {
  const root = tags(text).next().value;
  if (root?.end !== false || !isOpcRoot(root)) return undefined;
  const found = startTags(text, "relationship");
  if (found === undefined || found.some((attributes) => repeatsLocal(attributes, RELATIONSHIP_ATTRIBUTES))) return undefined;
  return found.map((attributes) => {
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
 * Whether a reference is one a reader may read differently than this check:
 * a C0 control or DEL anywhere, white space at either end, or a ":" before
 * its first "/" (a scheme a reader may reach by trimming).
 */
export function unsafeReference(text: string): boolean {
  // eslint-disable-next-line no-control-regex -- control characters are what this refuses
  if (/[\0-\x1f\x7f]/u.test(text) || /^\s|\s$/u.test(text)) return true;
  const colon = text.indexOf(":");
  const slash = text.indexOf("/");
  return colon !== -1 && (slash === -1 || colon < slash);
}

/**
 * A relative reference resolved against `base` (a folder path, "" or
 * ending in "/") to a lowercased package path; undefined unless it stays
 * inside the package: not an unsafeReference, no leading `/` (unless
 * `rooted`, when one resolves against the package root) or `//`, no
 * backslash, no scheme, no empty segment and no `..` above the root, in
 * the raw text and with percent escapes decoded.
 */
export function resolveInside(base: string, reference: string, rooted = false): string | undefined {
  let decoded: string;
  try {
    decoded = decodeURIComponent(reference);
  } catch {
    return undefined;
  }
  for (const text of [reference, decoded]) {
    if (text === "" || unsafeReference(text) || text.includes("\\") || /^[a-z][a-z0-9+.-]*:/iu.test(text)) return undefined;
    if (text.startsWith("//") || (text.startsWith("/") && !rooted)) return undefined;
  }
  const root = rooted && decoded.startsWith("/");
  const path: string[] = [];
  for (const segment of (root ? decoded.slice(1) : `${base}${decoded}`).split("/")) {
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
