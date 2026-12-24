/** A request bound was hit (R52); the call fails as a whole, with no partial result. */
export class LimitError extends Error {
  constructor(readonly kind: "search" | "time") {
    super(`${kind} limit reached`);
  }
}

/** Settles like `promise`, or rejects with a time LimitError once `signal` aborts. */
export function beforeDeadline<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new LimitError("time"));
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(new LimitError("time"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

/** Longest a loop of synchronous work runs before other requests, and the timer behind its own deadline, get a turn. */
const SLICE_MS = 20;

/**
 * Keeps a long loop from holding the event loop: it asks `due` at each step
 * and, when true, awaits `turn`, which rejects with a time LimitError once
 * the signal aborts. One step longer than the slice still runs whole.
 */
export class Pace {
  #since = performance.now();

  constructor(private readonly signal?: AbortSignal) {}

  get due(): boolean {
    return performance.now() - this.#since >= SLICE_MS;
  }

  async turn(): Promise<void> {
    // A timer phase runs between two immediates, so a deadline that passed has fired by then.
    for (let i = 0; i < 2; i++) await new Promise((resolve) => setImmediate(resolve));
    if (this.signal?.aborted === true) throw new LimitError("time");
    this.#since = performance.now();
  }
}

/** Iterates `source` until the deadline; each step races the signal, and a source that never waits is paced. */
export async function* untilDeadline<T>(
  source: AsyncIterable<T>,
  signal: AbortSignal,
): AsyncGenerator<T, void, undefined> {
  const iterator = source[Symbol.asyncIterator]();
  const pace = new Pace(signal);
  try {
    for (;;) {
      if (pace.due) await pace.turn();
      const step = await beforeDeadline(iterator.next(), signal);
      if (step.done === true) return;
      yield step.value;
    }
  } finally {
    // Best effort: a hung source may never answer.
    void iterator.return?.().catch(() => undefined);
  }
}
