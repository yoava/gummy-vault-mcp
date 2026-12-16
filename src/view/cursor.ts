const MAX_CURSOR_CHARS = 16384;

/** Opaque list cursor: the folder and the last entry the caller saw (R51). */
export function encodeCursor(folder: string, after: string): string {
  return Buffer.from(JSON.stringify([folder, after]), "utf8").toString("base64url");
}

/** The entry to continue after, or undefined when the cursor is malformed or for another folder. */
export function decodeCursor(cursor: unknown, folder: string): string | undefined {
  if (typeof cursor !== "string" || cursor === "" || cursor.length > MAX_CURSOR_CHARS) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    if (
      Array.isArray(parsed) &&
      parsed.length === 2 &&
      parsed[0] === folder &&
      typeof parsed[1] === "string"
    ) {
      return parsed[1];
    }
  } catch {
    // Malformed JSON falls through to undefined.
  }
  return undefined;
}
