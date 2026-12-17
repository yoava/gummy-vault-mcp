import { describe, expect, it } from "vitest";
import { InOrder, OPEN_CONCURRENCY } from "./ahead.js";

describe("TASK-003 AC-13: opens in flight for list and search", () => {
  it("AC-13: results come back in the order added, whatever order the tasks finish in", async () => {
    const opens = new InOrder<number>();
    const resolvers: ((value: number) => void)[] = [];
    for (let i = 0; i < 4; i++) opens.add(new Promise<number>((resolve) => resolvers.push(resolve)));
    for (const [i, resolve] of [...resolvers.entries()].reverse()) resolve(i);
    const out: number[] = [];
    while (opens.size > 0) out.push(await opens.next());
    expect(out).toEqual([0, 1, 2, 3]);
  });

  it("PRD-001.R52 and AC-13: the width starts at one and doubles per result taken, up to OPEN_CONCURRENCY", async () => {
    const opens = new InOrder<number>();
    const widths: number[] = [];
    for (let round = 0; round < 7; round++) {
      let added = 0;
      while (!opens.full) {
        opens.add(Promise.resolve(added));
        added++;
      }
      widths.push(opens.size);
      while (opens.size > 0) await opens.next();
    }
    expect(widths).toEqual([1, 2, 8, OPEN_CONCURRENCY, OPEN_CONCURRENCY, OPEN_CONCURRENCY, OPEN_CONCURRENCY]);
  });

  it("AC-13: a task abandoned after an early stop rejects without an unhandled rejection; a taken one rejects", async () => {
    const opens = new InOrder<number>();
    const failure = new Error("deadline");
    opens.add(Promise.reject(failure));
    opens.add(Promise.reject(failure));
    await expect(opens.next()).rejects.toBe(failure);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(opens.size).toBe(1);
  });
});
