import { setImmediate } from "node:timers/promises";
import type { Tools } from "../contracts.js";

/**
 * The work a stop waits for: a tool call and its audit record outlive the
 * connection that asked for them (R19), and use what the stop closes next.
 */
export class InFlight {
  readonly #active = new Set<Promise<void>>();
  #stopped = false;

  run<T>(work: () => Promise<T>): Promise<T> {
    if (this.#stopped) return Promise.reject(new Error("the server has stopped"));
    const result = work();
    const settle = (): void => void this.#active.delete(settled);
    const settled = result.then(settle, settle);
    this.#active.add(settled);
    return result;
  }

  /** Resolves once nothing runs; later work is refused unstarted. */
  async stop(): Promise<void> {
    while (this.#active.size > 0) {
      await Promise.all(this.#active);
      // One piece of work may lead to the next, such as an admitted request to its tool.
      await setImmediate();
    }
    this.#stopped = true;
  }
}

/** `tools` with every call run in `inFlight`. */
export function trackTools(tools: Tools, inFlight: InFlight): Tools {
  const { writes } = tools;
  return {
    list: (caller, args) => inFlight.run(() => tools.list(caller, args)),
    search: (caller, args) => inFlight.run(() => tools.search(caller, args)),
    read: (caller, args) => inFlight.run(() => tools.read(caller, args)),
    invalid: (caller, tool) => inFlight.run(() => tools.invalid(caller, tool)),
    ...(writes === undefined
      ? {}
      : {
          writes: {
            create: (caller, args) => inFlight.run(() => writes.create(caller, args)),
            edit: (caller, args) => inFlight.run(() => writes.edit(caller, args)),
            move: (caller, args) => inFlight.run(() => writes.move(caller, args)),
            delete: (caller, args) => inFlight.run(() => writes.delete(caller, args)),
            stop: () => {
              writes.stop();
            },
          },
        }),
  };
}
