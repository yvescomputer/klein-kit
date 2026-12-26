import type { SettledTurn } from "@klein-kit/protocol";
import { describe, expect, it } from "vitest";
import { standaloneHandoffInput } from "../src/handoff.js";

describe("standalone server context handoff", () => {
  const turns: SettledTurn[] = [
    {
      turnId: "first", outcome: "completed",
      input: [{ type: "text", text: "Check the tests" }, { type: "file", path: "/PRIVATE" }],
      steered: [{ turnId: "follow", input: "Check lint too" }],
      result: {
        turnId: "first", text: "Tests pass", stopReason: "interrupted",
        filesChanged: [{ path: "main.ts", kind: "modify", diff: "PRIVATE" }], raw: "PRIVATE",
      },
    },
    { turnId: "canceled", input: "PRIVATE", outcome: "failed", error: { message: "PRIVATE", code: "QUEUE_CANCELED" } },
  ];

  it("carries visible turns and changed paths, omits old files and private tool data", () => {
    const result = standaloneHandoffInput(turns, "Continue");
    expect(result).toMatch(/User: Check the tests.*User: Check lint too.*Assistant \(partial\): Tests pass.*Changed main.ts.*Continue$/s);
    expect(result).not.toContain("PRIVATE");
  });

  it("keeps the new prompt's structured parts intact", () => {
    const file = { type: "image" as const, path: "/new.png" };
    expect(standaloneHandoffInput([], [file])).toEqual([file]);
    expect(standaloneHandoffInput(turns, [file])).toEqual([{ type: "text", text: expect.stringContaining("Tests pass") }, file]);
    expect(standaloneHandoffInput(turns, [{ type: "text", text: "Look" }, file])).toEqual([
      { type: "text", text: expect.stringMatching(/Tests pass.*Look$/s) }, file,
    ]);
  });
});
