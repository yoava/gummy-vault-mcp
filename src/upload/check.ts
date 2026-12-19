import { activeContent, isActiveType } from "./active.js";
import { checkOffice } from "./office.js";
import { checkPdf } from "./pdf.js";
import type { Refusal } from "./refusal.js";
import { hasSvgRoot } from "./svg.js";
import { UPLOAD_TYPES, type UploadType } from "./types.js";

export type { Refusal } from "./refusal.js";

export interface UploadLimits {
  /** Most bytes a check may inflate from one file. */
  readonly inflateBytes: number;
}

/**
 * Why the content of an upload named with `extension` is refused, or
 * undefined when it may be written (PRD-001.R65, R50 at upload): text
 * types must be valid UTF-8, every other type must carry its signature,
 * PDF, OOXML, OpenDocument and svg files pass their deeper check, and
 * svg, html and css hold nothing that runs script (see `activeContent`),
 * by their extension and by `mediaType`, the type configured for it. A
 * type configured as markup or css is text whatever its extension, so a
 * png configured as `text/html` must be UTF-8 and pass the markup check.
 */
export function checkUpload(extension: string, bytes: Uint8Array, limits: UploadLimits, mediaType = ""): Refusal | undefined {
  const type = Object.hasOwn(UPLOAD_TYPES, extension) ? UPLOAD_TYPES[extension] : undefined;
  if (type === undefined) return { code: "type", message: `${extension} is not an uploadable type` };
  if (type.signature !== undefined && !type.signature(bytes)) {
    return { code: "signature", message: `content is not ${extension}: its signature does not match` };
  }
  let text: string | undefined;
  const active = isActiveType(mediaType);
  if (type.text === true || active) {
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      return { code: "not-utf8", message: `${extension} content must be valid UTF-8${type.text === true ? "" : ` as ${mediaType}`}` };
    }
  }
  const deep = deepCheck(extension, bytes, type, text, limits);
  return deep ?? (text === undefined ? undefined : activeContent(extension, text, mediaType));
}

function deepCheck(extension: string, bytes: Uint8Array, type: UploadType, text: string | undefined, limits: UploadLimits): Refusal | undefined {
  switch (type.deep) {
    case "pdf":
      return checkPdf(bytes, limits.inflateBytes);
    case "ooxml":
    case "odf":
      return checkOffice(bytes, extension, type, limits.inflateBytes);
    case "svg":
      return text !== undefined && hasSvgRoot(text) ? undefined : { code: "svg-root", message: "svg must have an <svg> root element" };
    case undefined:
      return undefined;
  }
}
