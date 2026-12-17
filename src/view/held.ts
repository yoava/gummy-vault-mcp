import type { Verdict } from "../contracts.js";
import { MAX_HELD_BYTES } from "../write/writer.js";

/** Opened files judged together share one facts call: at most this many per call. */
export const FACTS_BATCH = 256;

type Servable = Extract<Verdict, { servable: true }>;

/**
 * Opened files waiting, in order, for one facts call: settled before a file
 * would take the held bytes (raw bytes plus decoded text) past
 * MAX_HELD_BYTES, and once FACTS_BATCH files are held. Only a single file
 * larger than the cap is ever held past it.
 */
export class HeldBatch<T extends { readonly file: Servable }> {
  readonly #settle: (items: readonly T[]) => Promise<void>;
  readonly #items: T[] = [];
  #bytes = 0;

  constructor(settle: (items: readonly T[]) => Promise<void>) {
    this.#settle = settle;
  }

  /** Holds `item`, settling the batch once it is full; with nothing held, an item that needs no facts settles at once. */
  async add(item: T, needsFacts = true): Promise<void> {
    if (!needsFacts && this.#items.length === 0) {
      await this.#settle([item]);
      return;
    }
    const bytes = item.file.bytes.length + (item.file.text?.length ?? 0) * 2;
    if (this.#bytes + bytes > MAX_HELD_BYTES) await this.flush();
    this.#items.push(item);
    this.#bytes += bytes;
    if (this.#items.length >= FACTS_BATCH) await this.flush();
  }

  /** Settles every held item. */
  async flush(): Promise<void> {
    const items = this.#items.splice(0);
    this.#bytes = 0;
    if (items.length > 0) await this.#settle(items);
  }
}
