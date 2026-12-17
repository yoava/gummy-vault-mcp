/** CPU profile of one async call, summarized as the frames and files with the most self time. */
import { Session } from "node:inspector/promises";

interface Node {
  readonly id: number;
  readonly callFrame: { readonly functionName: string; readonly url: string; readonly lineNumber: number };
  readonly children?: readonly number[];
}

interface Profile {
  readonly nodes: readonly Node[];
  readonly samples: readonly number[];
  readonly timeDeltas: readonly number[];
}

export async function profile(label: string, call: () => Promise<unknown>, top = 15): Promise<string[]> {
  const session = new Session();
  session.connect();
  try {
    await session.post("Profiler.enable");
    await session.post("Profiler.setSamplingInterval", { interval: 200 });
    await session.post("Profiler.start");
    await call();
    const { profile: result } = (await session.post("Profiler.stop")) as unknown as { profile: Profile };
    return summarize(label, result, top);
  } finally {
    session.disconnect();
  }
}

function summarize(label: string, result: Profile, top: number): string[] {
  const byId = new Map(result.nodes.map((node) => [node.id, node]));
  const frames = new Map<string, number>();
  const files = new Map<string, number>();
  let total = 0;
  result.samples.forEach((id, i) => {
    const us = result.timeDeltas[i] ?? 0;
    const frame = byId.get(id)?.callFrame;
    if (frame === undefined) return;
    total += us;
    const file = frame.url === "" ? "(native)" : frame.url.replace(/^.*\/(src|bench|node_modules)\//u, "$1/");
    const name = `${frame.functionName === "" ? "(anonymous)" : frame.functionName} ${file}:${String(frame.lineNumber + 1)}`;
    frames.set(name, (frames.get(name) ?? 0) + us);
    files.set(file, (files.get(file) ?? 0) + us);
  });
  const rank = (map: Map<string, number>): string[] =>
    [...map.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, top)
      .map(([name, us]) => `  ${(us / 1000).toFixed(0).padStart(6)} ms ${((100 * us) / total).toFixed(1).padStart(5)}%  ${name}`);
  return [`profile ${label}: ${(total / 1000).toFixed(0)} ms sampled`, " self time by frame:", ...rank(frames), " self time by file:", ...rank(files)];
}
