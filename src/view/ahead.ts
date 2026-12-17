/**
 * Opens list and search keep in flight at once: enough to overlap file
 * system latency, few enough to bound descriptors and the bytes opened
 * ahead of judging (at most this many files beyond a HeldBatch).
 */
export const OPEN_CONCURRENCY = 16;

/**
 * Started tasks handed back in the order they were added. The caller adds
 * while not `full` and takes `next` otherwise. The width starts at one and
 * doubles with each result taken, up to `max`, so a call that stops after
 * its first file has opened no other. A task never taken may reject
 * unobserved.
 */
export class InOrder<T> {
  readonly #running: Promise<T>[] = [];
  readonly #max: number;
  #width = 1;

  constructor(max = OPEN_CONCURRENCY) {
    this.#max = max;
  }

  get size(): number {
    return this.#running.length;
  }

  get full(): boolean {
    return this.#running.length >= this.#width;
  }

  add(task: Promise<T>): void {
    // Observed here so a task abandoned after an early stop is no unhandled rejection; `next` still rejects with it.
    task.catch(() => undefined);
    this.#running.push(task);
  }

  /** The oldest task's result. */
  next(): Promise<T> {
    const task = this.#running.shift();
    this.#width = Math.min(this.#max, this.#width * 2);
    return task ?? Promise.reject(new Error("nothing in flight"));
  }
}
