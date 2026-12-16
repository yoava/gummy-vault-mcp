import { createHash } from "node:crypto";

/** SHA-256 hex of a file's bytes: the revision `read` returns and `edit` requires. */
export function revisionOf(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}
