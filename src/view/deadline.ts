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

/** Iterates `source` until the deadline; each step races the signal. */
export async function* untilDeadline<T>(
  source: AsyncIterable<T>,
  signal: AbortSignal,
): AsyncGenerator<T, void, undefined> {
  const iterator = source[Symbol.asyncIterator]();
  try {
    for (;;) {
      const step = await beforeDeadline(iterator.next(), signal);
      if (step.done === true) return;
      yield step.value;
    }
  } finally {
    // Best effort: a hung source may never answer.
    void iterator.return?.().catch(() => undefined);
  }
}
