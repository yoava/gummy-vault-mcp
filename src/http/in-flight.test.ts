import { describe, expect, it } from "vitest";
import type { Identity, Tools, WriteTools } from "../contracts.js";
import { InFlight, trackTools } from "./in-flight.js";

const caller: Identity = { issuer: "https://example.com", subject: "user-1" };

function gate(): { readonly opened: Promise<void>; open: () => void } {
  let open = (): void => undefined;
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { opened, open };
}

describe("TASK-041 (PRD-001.R19): a stop waits for the work in flight", () => {
  it("TASK-041: waits for work that fails, and for work that follows other work", async () => {
    const inFlight = new InFlight();
    const { opened, open } = gate();
    const seen: string[] = [];
    const first = inFlight.run(async () => {
      await opened;
      throw new Error("first");
    });
    const second = first.catch(() => inFlight.run(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      seen.push("second");
    }));
    const stopped = inFlight.stop().then(() => seen.push("stopped"));
    open();
    await Promise.all([second, stopped]);
    expect(seen).toEqual(["second", "stopped"]);
  });

  it("TASK-041: work offered after the stop never starts", async () => {
    const inFlight = new InFlight();
    await inFlight.stop();
    let ran = false;
    await expect(inFlight.run(() => ((ran = true), Promise.resolve()))).rejects.toThrow("the server has stopped");
    expect(ran).toBe(false);
  });

  it("TASK-041: every tool call is held, writes included", async () => {
    const { opened, open } = gate();
    const slow = async () => {
      await opened;
      return { ok: false, outcome: "unavailable", message: "not found" } as const;
    };
    const writes: WriteTools = { create: slow, edit: slow, move: slow, delete: slow, stop: () => undefined };
    const tools: Tools = { list: slow, search: slow, read: slow, invalid: () => opened, writes };
    const calls: ((held: Tools) => Promise<unknown> | undefined)[] = [
      (held) => held.list(caller, {}),
      (held) => held.search(caller, { query: "a" }),
      (held) => held.read(caller, { path: "a.md" }),
      (held) => held.invalid(caller, "read"),
      (held) => held.writes?.create(caller, { path: "a.md", content: "" }),
      (held) => held.writes?.edit(caller, { path: "a.md", revision: "", append: "" }),
      (held) => held.writes?.move(caller, { path: "a.md", to: "b.md" }),
      (held) => held.writes?.delete(caller, { path: "a.md" }),
    ];
    let stopped = 0;
    const stops = calls.map(async (call) => {
      const inFlight = new InFlight();
      void call(trackTools(tools, inFlight));
      await inFlight.stop();
      stopped++;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(stopped).toBe(0);
    open();
    await Promise.all(stops);
    expect(trackTools({ list: slow, search: slow, read: slow, invalid: () => opened }, new InFlight()).writes).toBeUndefined();
  });
});
