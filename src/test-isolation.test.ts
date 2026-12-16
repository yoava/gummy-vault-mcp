import { userInfo } from "node:os";
import { expect, it } from "vitest";

it("runs with a temporary HOME, never the real one", () => {
  expect(process.env.HOME).toBeDefined();
  expect(process.env.HOME).not.toBe(userInfo().homedir);
});
