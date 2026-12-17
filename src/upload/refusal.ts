/** Why an upload's content is refused: `code` goes to the audit log, `message` to the caller. */
export interface Refusal {
  readonly code: string;
  readonly message: string;
}

/** Node's error code for an inflate past its `maxOutputLength`. */
export function tooLarge(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === "ERR_BUFFER_TOO_LARGE";
}
