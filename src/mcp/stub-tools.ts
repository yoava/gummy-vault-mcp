import type { Tools } from "../contracts.js";

/** Placeholder until the caller view lands: serves nothing. */
export const stubTools: Tools = {
  list: () => Promise.resolve({ ok: true, value: { entries: [] }, bytes: 0 }),
  search: () => Promise.resolve({ ok: true, value: { hits: [] }, bytes: 0 }),
  read: () =>
    Promise.resolve({ ok: false, outcome: "unavailable", message: "not found" }),
};
